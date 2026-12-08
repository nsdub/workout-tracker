// Pure program logic: phase calendar, rotation, prescriptions, progression,
// stall detection, PRs, input validation. No DOM, no storage — testable in node.

export function roundLoad(w) {
  return Math.round(w / 2.5) * 2.5;
}

// ——— Units ———
// Every weight the engine stores, compares, or emits is in POUNDS. A machine
// labelled in kilograms is a display fact: the athlete types kg, the app keeps
// lb, and the card shows kg again. No machine ladders, no pin snapping — the
// gyms change (2026-09-02 and since), the machines change with them, and a
// weight he can type is a weight he lifted.
export const KG_PER_LB = 0.45359237;
export const toKg = (lb) => lb * KG_PER_LB;
export const toLb = (kg) => kg / KG_PER_LB;
// Round a weight to the precision a stored number needs: three decimals keep
// a kg entry exact on the way back (52.5 kg → 115.743 lb → 52.5 kg).
export const roundW = (w) => (w == null ? w : Math.round(w * 1000) / 1000);
export const DEFAULT_KG_STEP = 2.5;
export const DUMBBELL_ISOLATION_STEP = 2.5;
export const DUMBBELL_FINE_UNTIL = 25;

// The unit this lift is shown and typed in: the exercise's own (a gym-profile
// overlay sets it per machine), else the plan's default, else lb.
export function unitFor(plan, id) {
  const u = exMeta(plan, id).unit ?? plan.units ?? 'lb';
  return u === 'kg' ? 'kg' : 'lb';
}

// A gym profile is the athlete's own per-machine facts at ONE gym: which unit
// a machine reads in, and what he actually does in a slot there ("Barbell",
// "one-arm dumbbell row"). Overlaid on the plan's exercises the same way
// accepted decisions overlay its sessions — plan.json is never rewritten.
export function applyGymProfile(plan, profile) {
  if (!profile || !Object.keys(profile).length) return plan;
  const exercises = { ...plan.exercises };
  for (const [id, p] of Object.entries(profile)) {
    if (!p || typeof p !== 'object') continue;
    const base = exercises[id] ?? { name: id };
    const next = { ...base };
    if (p.unit === 'kg' || p.unit === 'lb') next.unit = p.unit;
    if (typeof p.as === 'string' && p.as.trim() && !sameLiftName(p.as, base.name)) next.as = p.as.trim();
    exercises[id] = next;
  }
  return { ...plan, exercises };
}

// The machine steps the trainer recorded for ONE gym, from his own readouts
// (program.json `gym_steps`: { "<gym>": { "<exercise-id>": <lb step> } }).
// A selectorized leg press that moves in 20 lb steps cannot load 210, and on
// 3 December the app's card asked exactly that. A lift with a gym step climbs
// by that step and lands on that grid.
export function applyGymSteps(plan, gym) {
  const steps = plan?.gymSteps?.[gym ?? ''];
  if (!steps || typeof steps !== 'object') return plan;
  const exercises = { ...plan.exercises };
  for (const [id, step] of Object.entries(steps)) {
    if (!(typeof step === 'number' && step > 0)) continue;
    exercises[id] = { ...(exercises[id] ?? { name: id }), increment: step, stepGrid: true };
  }
  return { ...plan, exercises };
}

// Back-off weeks (calibration 90%, deload 80%) must never round UP past their
// target and must land on the lift's OWN increment grid — 5 lb upper / 10 lb
// lower, or 2.5 kg on a kg machine. Rounds the reduced load DOWN to that
// increment; a loaded lift is never dropped below a single increment.
export function backoffLoad(w, inc) {
  if (!(inc > 0)) return roundLoad(w); // no known increment → legacy 2.5 grid
  // 1e-4 of a step of slack: a stored kg weight is rounded to 0.001 lb, and
  // without it 80% of 50 kg (a clean 16 steps) floors to 15 steps = 37.5 kg.
  return roundW(Math.max(inc, Math.floor(w / inc + 1e-4) * inc));
}

// The grid snap means "90%" is almost never 90% — 185 × 0.9 lands at 165,
// which is really 89%. One place computes both the weight and the ratio it
// actually is, so every label downstream can tell the truth instead of
// asserting the nominal target.
export function backoffInfo(base, factor, inc) {
  const weight = backoffLoad(base * factor, inc);
  return { weight, pct: Math.round((weight / base) * 100) };
}

export function exMeta(plan, id) {
  return plan.exercises[id] || { name: id };
}

// ——— Muscles ———
// The nineteen groups a weekly set count is kept against. Every catalogue
// entry names its primary and secondary movers from THIS list and nothing
// else; the daily review must give a verdict on every one of them, and the
// validator refuses a packet that skips one. A set counts 1 for each primary
// mover and 0.5 for each secondary — the usual "fractional sets" convention,
// stated here once so the dossier, the validator and the screen agree.
export const MUSCLES = [
  'chest', 'front-delts', 'side-delts', 'rear-delts', 'lats', 'upper-back', 'traps', 'neck', 'lower-back',
  'biceps', 'triceps', 'forearms', 'quads', 'hamstrings', 'glutes', 'adductors', 'abductors', 'calves', 'abs',
];
// Neck was added 2026-11-18: he wrote "there are no neck exercises in the
// program. this is an obvious mix in bodybuilding training". It was missing
// from this list, so no review could see it, count it or program it.
export const SECONDARY_WEIGHT = 0.5;

// Sets credited to each muscle by ONE exercise for `n` sets. An exercise with
// no muscle tags credits nothing — and the dossier lists it, so an untagged
// lift is visible rather than silently zero.
export function creditSets(plan, id, n) {
  const m = exMeta(plan, id).muscles;
  const out = {};
  if (!m || !(n > 0)) return out;
  for (const k of m.primary ?? []) out[k] = (out[k] ?? 0) + n;
  for (const k of m.secondary ?? []) out[k] = (out[k] ?? 0) + n * SECONDARY_WEIGHT;
  return out;
}

const addInto = (acc, part) => { for (const [k, v] of Object.entries(part)) acc[k] = (acc[k] ?? 0) + v; return acc; };

// How many sessions of the rotation land in one calendar week. The trainer
// may say (`sessions_per_week` in the program); otherwise the app's own
// projection holds: one rest day after each pass, so six days are one week
// and a four-day rotation runs 4 × 7/5 = 5.6 sessions a week.
export function sessionsPerWeek(plan) {
  const len = (plan.rotation ?? Object.keys(plan.sessions)).length || 1;
  return typeof plan.sessionsPerWeek === 'number' && plan.sessionsPerWeek > 0 ? plan.sessionsPerWeek : len * 7 / (len + 1);
}
const weekFactor = (plan) => sessionsPerWeek(plan) / ((plan.rotation ?? Object.keys(plan.sessions)).length || 1);

// What the rotation PLANS per muscle per calendar week: one pass through the
// rotation, scaled to sessions per week (exactly one pass for six days with
// a rest day). This is the "weekly sets" number the review quotes — and the
// validator recomputes it from the program so the number on screen cannot
// drift from the program it claims to describe.
export function plannedWeeklyByMuscle(plan) {
  const acc = Object.fromEntries(MUSCLES.map((m) => [m, 0]));
  for (const type of plan.rotation ?? Object.keys(plan.sessions)) {
    for (const slot of plan.sessions[type]?.exercises ?? []) addInto(acc, creditSets(plan, slot.id, slot.sets));
  }
  const f = weekFactor(plan);
  for (const k of Object.keys(acc)) acc[k] = Math.round(acc[k] * f * 10) / 10;
  return acc;
}

// DIRECT sets only: a set counts 1 for each PRIMARY mover and nothing for a
// secondary. The weighted count above is the one the targets judge; this one
// exists so the trainer can never quote one convention to defend a slot and
// the other to criticise it. On 2026-11-12 the review defended four seated
// row sets with "upper back has 8 direct sets, the floor" while the same
// packet called upper back 19.5 weighted sets, over its ceiling.
export function directWeeklyByMuscle(plan) {
  const acc = Object.fromEntries(MUSCLES.map((m) => [m, 0]));
  for (const type of plan.rotation ?? Object.keys(plan.sessions)) {
    for (const slot of plan.sessions[type]?.exercises ?? []) {
      for (const m of exMeta(plan, slot.id)?.muscles?.primary ?? []) if (m in acc) acc[m] += slot.sets ?? 0;
    }
  }
  const f = weekFactor(plan);
  if (f !== 1) for (const k of Object.keys(acc)) acc[k] = Math.round(acc[k] * f * 10) / 10;
  return acc;
}

// What he actually DID per muscle across the given entries. A set counts
// when it carries work (reps, or seconds on a timed slot). Substitutes
// (`as`) are credited to the slot's own muscles: a barbell in a smith slot
// trains the same thing.
export function doneByMuscle(plan, entries) {
  const acc = Object.fromEntries(MUSCLES.map((m) => [m, 0]));
  for (const e of entries) {
    if (e.supplemental) continue;
    for (const x of e.exercises ?? []) {
      const n = (x.sets ?? []).filter((s) => (s.reps ?? 0) >= 1).length;
      addInto(acc, creditSets(plan, x.id, n));
    }
  }
  for (const k of Object.keys(acc)) acc[k] = Math.round(acc[k] * 10) / 10;
  return acc;
}

// ——— The program (trainer-owned, data/coach/program.json) ———
// Since v88 the trainer SETS the program: program.json carries the six
// session templates, any lifts it added to the catalogue, and an append-only
// log of every change with its reason. The app runs it directly. The changes
// the athlete has not yet read are what the Mission tab's dot counts.
export function programChangesSince(program, sinceVersion = 0) {
  const v = Number(sinceVersion) || 0;
  return (program?.changes ?? []).filter((c) => (c.version ?? 0) > v);
}

// The progression step for a lift, IN POUNDS. A kg machine steps in kg
// (2.5 by default, or the exercise's own incrementKg) and the lb figure is
// that step converted, so a prescription lands on a number the kg dial shows.
export function increment(plan, id, atWeight = null) {
  const meta = exMeta(plan, id);
  if (meta.bodyweight) return 0;
  if (unitFor(plan, id) === 'kg') {
    const kg = typeof meta.incrementKg === 'number' && meta.incrementKg > 0 ? meta.incrementKg : DEFAULT_KG_STEP;
    return toLb(kg); // exact — rounding it here drifts a floored 40 kg to 37.5
  }
  // A lift that lives on its own grid — 2.5 lb dumbbell steps, a 7.5 lb
  // stack — can say so per-exercise; the upper/lower rule is only the
  // default, not a law of the gym.
  if (typeof meta.increment === 'number' && meta.increment > 0) return meta.increment;
  // A light dumbbell isolation lift climbs one dumbbell at a time. The 5 lb
  // upper-body default took a lateral raise from 17.5 straight to 22.5 on
  // 5 December, past the 20 he picked up instead ("Idiotic weight suggestion").
  // Racks step 2.5 lb only in the light end; from 25 lb up they go in 5s.
  if (meta.equipment === 'dumbbell' && meta.compound !== true) {
    return atWeight != null && atWeight >= DUMBBELL_FINE_UNTIL ? 5 : DUMBBELL_ISOLATION_STEP;
  }
  // A catalogue entry can declare itself a heavy lower lift (`lower: true`)
  // so a squat the trainer rotates in steps in 10s without a rules edit.
  return (meta.lower === true || plan.rules.progression.lowerExercises.includes(id))
    ? plan.rules.progression.lowerIncrement
    : plan.rules.progression.upperIncrement;
}

// The same step in the unit the lift is shown in — what the numpad's ± walks.
export function incrementShown(plan, id) {
  const inc = increment(plan, id);
  return unitFor(plan, id) === 'kg' ? Math.round(toKg(inc) * 100) / 100 : inc;
}

// ——— Structural decisions (the trainers change the PROGRAM, not just loads) ———
// A panel proposal — drop this slot, add that lift, cut these sets — becomes
// real the moment the athlete accepts it, and it applies as an OVERLAY on the
// plan rather than by rewriting plan.json. That matters: the plan stays the
// signed program, the change is one line in data/coach/decisions.json, and
// declining or undoing is the same one line going the other way.

export function proposalId(p) {
  return `${p.date ?? ''}:${p.kind}:${p.exercise}:${p.scope ?? 'all'}`;
}

// A movement's own prescription where the signed plan already defines it, so
// a swap can adopt the replacement's real reps and units instead of wearing
// the outgoing slot's. Always reads the ORIGINAL plan, never the overlay
// being built, so the answer doesn't depend on decision order.
export function nativeSlot(plan, id) {
  for (const s of Object.values(plan.sessions)) {
    const hit = s.exercises.find((x) => x.id === id);
    if (hit) return hit;
  }
  return null;
}

// The athlete's answers, REPLAYED IN THE ORDER HE GAVE THEM, applied to the
// session templates. decisions.json is an append-only ledger, so order is the
// whole meaning: it is what makes a retraction say "undo what I said before"
// instead of "veto this slot forever".
// A session id is a storage key and a world key: never one of the app's two
// non-workout spaces ('sb' the Atlas, 'cb' Mission Control), never a name an
// ordinary object already answers to ('constructor', 'toString', …).
export const RESERVED_SESSION_IDS = ['sb', 'cb'];
export const sessionIdOk = (k) => typeof k === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(k)
  && !RESERVED_SESSION_IDS.includes(k) && !(k in Object.prototype);

export function effectivePlan(plan, decisions = [], program = null) {
  // THE PROGRAM FILE WINS. When the trainer has written data/coach/program.json
  // its sessions ARE the program and the decisions ledger is history (program
  // v1 was the snapshot of plan + every accepted decision, so nothing he
  // said yes to is lost). Lifts the trainer added to the catalogue overlay
  // plan.json's; a lift defined in both keeps the program's entry.
  if (program && program.sessions && typeof program.sessions === 'object') {
    // The program's days ARE the days (2026-12-07). Until then a day the
    // program left out kept plan.json's template, so a day the trainer
    // dropped came back as the signed version of it. A plan.json day of the
    // same id still lends its fields (the program's win).
    const sessions = {};
    let any = false;
    for (const [k, s] of Object.entries(program.sessions)) {
      if (!Array.isArray(s?.exercises) || !sessionIdOk(k)) continue;
      sessions[k] = { ...(plan.sessions?.[k] ?? {}), ...s, exercises: s.exercises.map((x) => ({ ...x })) };
      any = true;
    }
    if (any) {
      // A program entry for an id the catalogue already has is a PARTIAL
      // override (retag its muscles, fix a name); a new id is a whole entry.
      const exercises = { ...plan.exercises };
      for (const [id, x] of Object.entries(program.exercises ?? {})) {
        if (x && typeof x === 'object') exercises[id] = { ...(plan.exercises[id] ?? {}), ...x };
      }
      // The trainer owns the shape of the training, not only its contents
      // (2026-12-07, his words: the trainer "has the freedom to decide
      // whatever the trainer wants", and the app must "ingest the training
      // regime"). So the program may also name its own days and their order
      // (`rotation`: any session ids it defines) and its own calendar
      // (`phases`: same shape as plan.json's). Malformed ones are ignored,
      // never half-applied: the validator says why.
      const own = Array.isArray(program.rotation) && program.rotation.length
        && program.rotation.every((id) => sessions[id]) ? [...program.rotation] : null;
      // No (valid) rotation of its own: the signed order, minus days the
      // program does not have, plus the program's new days at the end.
      const kept = (plan.rotation ?? []).filter((id) => sessions[id]);
      const rotation = own ?? [...kept, ...Object.keys(sessions).filter((id) => !kept.includes(id))];
      const ISO = /^\d{4}-\d{2}-\d{2}$/;
      const phases = Array.isArray(program.phases) && program.phases.length
        && program.phases.every((p) => p && p.id && p.type && ISO.test(p.start ?? '') && ISO.test(p.end ?? '') && p.start <= p.end)
        ? program.phases.map((p) => ({ name: p.id, ...p })).sort((x, y) => x.start.localeCompare(y.start)) : null;
      return {
        ...plan, sessions, exercises, programVersion: program.version ?? null,
        rotation,
        ...(typeof program.sessions_per_week === 'number' && program.sessions_per_week > 0 ? { sessionsPerWeek: program.sessions_per_week } : {}),
        ...(phases ? { phases, signedPhases: plan.phases } : {}),
        ...(program.gym_steps && typeof program.gym_steps === 'object' ? { gymSteps: program.gym_steps } : {}),
      };
    }
  }
  // Sort by when he actually answered. The previous version trusted array
  // position for "newest wins", which is only correct if the file happens to
  // be in chronological order — nothing guaranteed that, and a synced or
  // merged ledger need not be. Ties (and pre-`decided_at` rows) keep their
  // original order, so a hand-built list still replays as written.
  // A row with no usable `decided_at` inherits the time of the row before it,
  // so it holds its place instead of teleporting to the front of the ledger.
  // Without that, appending an unstamped decision (a dry-run asking "what
  // would accepting this do?") replays it BEFORE every dated row, and an old
  // retraction cancels a change that was meant to happen after it.
  let carried = 0;
  const ordered = decisions
    .map((d, i) => {
      const parsed = Date.parse(d?.decided_at ?? '');
      if (Number.isFinite(parsed)) carried = parsed;
      return { d, i, t: carried };
    })
    .filter((x) => x.d?.proposal?.kind)
    .sort((a, b) => (a.t - b.t) || (a.i - b.i))
    .map((x) => x.d);
  // A later decision on the SAME proposal replaces the earlier one — undo is
  // just another decision.
  const latest = new Map();
  for (const d of ordered) latest.set(proposalId(d.proposal), d);

  const slotKey = (p) => `${p.exercise}:${p.scope ?? null}`;
  const live = [];
  for (const d of ordered) {
    if (latest.get(proposalId(d.proposal)) !== d || d.decision !== 'accepted') continue;
    const p = d.proposal;
    // A `keep` is a RETRACTION: the trainers changed their mind, or a later
    // audit overturned an earlier call, and accepting it undoes that call
    // without the athlete hunting down the original. It cancels only what he
    // had accepted BEFORE it, on that exercise+scope.
    //
    // It is NOT a permanent veto. Treating it as one — filtering the whole
    // accepted set, with no notion of time — meant the 2026-07-22 face-pull
    // reversal silently blocked every future change to that slot: the panel
    // could re-argue the case with new evidence, he could tap Yes, and the
    // program would not move. Nothing surfaced the no-op.
    if (p.kind === 'keep') {
      for (let i = live.length - 1; i >= 0; i--) if (slotKey(live[i]) === slotKey(p)) live.splice(i, 1);
      continue;
    }
    live.push(p);
  }
  if (!live.length) return plan;

  const next = { ...plan, sessions: Object.fromEntries(Object.entries(plan.sessions).map(([k, s]) => [k, { ...s, exercises: [...s.exercises] }])) };
  const targets = (scope) => (scope && next.sessions[scope] ? [scope] : Object.keys(next.sessions));

  for (const p of live) {
    for (const t of targets(p.scope)) {
      const list = next.sessions[t].exercises;
      const i = list.findIndex((x) => x.id === p.exercise);
      if (p.kind === 'remove') {
        if (i !== -1) list.splice(i, 1);
      } else if (p.kind === 'volume') {
        if (i !== -1 && p.sets > 0) list[i] = { ...list[i], sets: Math.round(p.sets) };
      } else if (p.kind === 'swap') {
        // Keep the slot's POSITION and set count, change the movement — but
        // NEVER carry the old slot's reps or units onto the new one. The
        // plank slot is `repMin/repMax: 60, repUnit: 'sec'`; spreading that
        // onto a rep movement is how the app prescribed "Hanging Leg Raise
        // 2 × 60 sec" on 2026-07-30 — a timed hold five times longer than
        // the hardest set he had ever logged, for an exercise measured in
        // reps. The replacement's own shape wins: the proposal's explicit
        // `slot` first (the trainer's call), else the movement's real
        // prescription elsewhere in the signed plan. If the swap crosses the
        // timed/untimed boundary and neither is available, it is dropped
        // rather than guessed at — same rule as an unknown replacement.
        if (i !== -1 && p.replacement && plan.exercises[p.replacement]) {
          const shape = p.slot ?? nativeSlot(plan, p.replacement);
          const crosses = !!plan.exercises[p.exercise]?.timed !== !!plan.exercises[p.replacement]?.timed;
          if (shape || !crosses) {
            const slot = { ...list[i], id: p.replacement, seed: null, seedNote: `Swapped in for ${exMeta(plan, p.exercise).name} — set your working weight` };
            if (shape) {
              // sets stay with the SLOT (the program's volume for this
              // position) unless the proposal explicitly reallocates it.
              if (p.slot?.sets > 0) slot.sets = Math.round(p.slot.sets);
              if (shape.repMin > 0) slot.repMin = Math.round(shape.repMin);
              if (shape.repMax >= shape.repMin) slot.repMax = Math.round(shape.repMax);
              if (shape.rest > 0) slot.rest = shape.rest;
              if (shape.repUnit) slot.repUnit = shape.repUnit;
              else delete slot.repUnit;
            }
            list[i] = slot;
          }
        }
      } else if (p.kind === 'reprange') {
        // Change what a slot ASKS FOR without touching the movement — e.g.
        // flipping which push day carries the heavy 8-10 exposure and which
        // carries the 10-12, when the logs show the labels are backwards.
        if (i !== -1 && p.repMin > 0 && p.repMax >= p.repMin) {
          list[i] = { ...list[i], repMin: Math.round(p.repMin), repMax: Math.round(p.repMax) };
        }
      } else if (p.kind === 'reorder') {
        if (i !== -1 && Number.isInteger(p.position)) {
          const [slot] = list.splice(i, 1);
          list.splice(Math.max(0, Math.min(list.length, p.position)), 0, slot);
        }
      } else if (p.kind === 'add') {
        if (i === -1 && plan.exercises[p.exercise] && p.slot?.sets > 0) {
          const slot = {
            id: p.exercise, sets: p.slot.sets, repMin: p.slot.repMin ?? 8, repMax: p.slot.repMax ?? 12,
            rest: p.slot.rest ?? 90, seed: p.slot.seed ?? null,
            seedNote: p.slot.seed == null ? 'Added by your trainers — set your working weight' : undefined,
          };
          const at = Number.isInteger(p.position) ? p.position : list.length;
          list.splice(Math.max(0, Math.min(list.length, at)), 0, slot);
        }
      }
    }
  }
  return next;
}

// ——— Phase calendar ———

export function phaseForDate(plan, dateStr, overrideId = null) {
  const phases = plan.phases;
  let phase = overrideId ? phases.find((p) => p.id === overrideId) : null;
  // A lock naming a phase the live calendar no longer has is no lock.
  if (overrideId && !phase) overrideId = null;
  if (!phase) {
    phase = phases.find((p) => dateStr >= p.start && dateStr <= p.end);
    if (!phase && dateStr > phases[phases.length - 1].end) phase = phases[phases.length - 1];
    // The trainer's own calendar (effectivePlan keeps the signed one as
    // signedPhases): a date before its first phase is read from the signed
    // calendar, and a date in a gap between two of its phases continues the
    // phase that started last. The validator fails gaps; this keeps the card
    // honest if one slips through.
    if (!phase && plan.signedPhases && dateStr < phases[0].start) phase = plan.signedPhases.find((p) => dateStr >= p.start && dateStr <= p.end) ?? null;
    if (!phase && dateStr > phases[0].start) phase = [...phases].reverse().find((p) => p.start <= dateStr) ?? null;
  }
  // `date` rides along so downstream (coach freshness) can judge age against
  // the night being prescribed rather than against wall-clock "now".
  if (!phase) return { phase: null, week: null, weeks: null, override: false, date: dateStr };
  const days = Math.max(0, Math.round((new Date(dateStr + 'T12:00') - new Date(phase.start + 'T12:00')) / 86400000));
  const weeks = Math.ceil((Math.round((new Date(phase.end + 'T12:00') - new Date(phase.start + 'T12:00')) / 86400000) + 1) / 7);
  return { phase, week: Math.floor(days / 7) + 1, weeks, override: !!overrideId, date: dateStr };
}

// ——— Rotation ———

// Exported because the DISPLAY layer needs the same fence. Every view that
// counted `store.history` raw inherited the cardio entries this filter
// exists to exclude: the session header read "night 63" on his 62nd lift,
// and Mission Control's "nights this week" gauge read 7/6 over a six-day
// rotation. The discipline was here; the screens just weren't using it.
export function sortedHistory(history) {
  // Supplemental entries (logged conditioning / cardio) carry no barbell work and
  // must never move "what's next" or feed a prescription. Fencing them here covers
  // rotationNext, lastPerformance/performances, isStalled, and validateSet in one
  // place — the same discipline as the deload/sinceDate fences.
  return [...history].filter((e) => !e.supplemental).sort((a, b) => a.date.localeCompare(b.date));
}

export function rotationNext(plan, history, override = null) {
  // Manual day pin (settings.dayOverride): after a break the athlete picks
  // where the six-day order resumes; the pin is consumed when a new night is
  // banked (store.upsertEntry). Only a session the plan knows is honored — a
  // pin persisted under an older plan falls back to the automatic order.
  if (override && plan.sessions?.[override]) return override;
  const rot = plan.rotation;
  const sorted = sortedHistory(history);
  // The order continues from the last day that IS in the rotation: an extra
  // day the trainer steered (or he pinned) off the rotation must not restart
  // the cycle at day one. A rotation none of whose days were ever logged (a
  // new split) starts at its first day.
  const last = [...sorted].reverse().find((e) => rot.includes(e.session_type));
  if (!last) return rot[0];
  return rot[(rot.indexOf(last.session_type) + 1) % rot.length];
}

// Which session tonight actually is, in order of authority: the athlete's
// own pin (settings.dayOverride) > a FRESH review's `session_expected` > the
// rotation. The trainer steering the day is new in v88 and is what a trainer
// does after a skipped night: on 2026-10-13 Legs A had been missed for
// fifteen days (sick, then the rotation resumed one day late) and the
// rotation would have sent him to Legs B again. The packet goes stale the
// moment he logs anything, so a steer never outlives the night it was for.
export function nextSession(plan, history, { override = null, coach = null, today = null } = {}) {
  if (override && plan.sessions?.[override]) return override;
  const steer = coach?.session_expected;
  if (steer && plan.sessions?.[steer] && coachFresh(history, coach, today)) return steer;
  return rotationNext(plan, history, null);
}

// ——— Performance lookups ———

// Most recent logged performance of an exercise within a session type.
// sinceDate fences off the legacy import; skipPhases fences off deload entries
// so a meso never progresses off deload loads.
// A SLOT'S LOAD HISTORY IS ONLY THE NIGHTS HE DID THE SAME MOVEMENT.
// `as` is what he actually did in the slot at that gym — the app's "Doing
// something else here". On 2026-09-17 the Calf Press slot carries
// as: "Kettlebell swing/thrusts", logged 35/40/45. Nothing in this chain read
// that field, so the app took a kettlebell swing as the calf press's new
// level: the next Legs B would have asked 40/45/50 of a man with a proven
// 300 lb calf press, and the trainers' dossier said the same. He had told the
// app exactly what he did; the app just wasn't reading it.
//
// Pass the `as` key to fence a reader — `as: null` means the program's own
// lift, a string means that substitute, and OMITTING the key leaves the
// reader unfenced. Display sites stay unfenced on purpose: the card shows
// that night WITH its `as` label, which is the honest thing to show.
//
// A substitute named the same as the lift itself is the lift itself. On 6 Dec
// he cleared the 28 Nov swaps by typing the program's own names ("Seated
// cable row wide", "Db curl"); the app stored them as substitutes, logged the
// night under them, and the fence then hid that night from the row's and the
// curl's next card. Names compare on letters and digits only.
export const sameLiftName = (a, b) => {
  const k = (x) => String(x ?? '').toLowerCase().replace(/^db\b/, 'dumbbell').replace(/[^a-z0-9]/g, '');
  return !!k(a) && k(a) === k(b);
};
const asOf = (ex) => (typeof ex?.as === 'string' && ex.as.trim() && !sameLiftName(ex.as, ex.name) ? ex.as.trim() : null);
const wants = (opts) => ('as' in opts ? (typeof opts.as === 'string' && opts.as.trim() ? opts.as.trim() : null) : undefined);
const movementOk = (ex, want) => want === undefined || asOf(ex) === want;

export function lastPerformance(history, sessionType, exId, opts = {}) {
  const { sinceDate = null, skipPhases = [] } = opts;
  const want = wants(opts);
  const sorted = sortedHistory(history);
  for (let i = sorted.length - 1; i >= 0; i--) {
    const e = sorted[i];
    if (e.session_type !== sessionType) continue;
    if (sinceDate && e.date < sinceDate) break;
    if (skipPhases.includes(e.phase)) continue;
    const ex = e.exercises.find((x) => x.id === exId);
    if (ex && ex.sets.length && movementOk(ex, want)) return { entry: e, ex };
  }
  return null;
}

// Most recent logged performance of an exercise in ANY session type — the
// honest answer to "what did I lift last time?" for lifts that live on
// several days of the rotation.
export function lastPerformanceAnywhere(history, exId, opts = {}) {
  const want = wants(opts);
  const sorted = sortedHistory(history);
  for (let i = sorted.length - 1; i >= 0; i--) {
    const ex = sorted[i].exercises.find((x) => x.id === exId);
    if (ex && ex.sets.length && movementOk(ex, want)) return { entry: sorted[i], ex };
  }
  return null;
}

// The lifts he can do in a slot tonight when its machine is taken or a joint
// hurts. The trainer's own picks (`alternates` on the program slot) come
// first; after them, catalogue lifts that train the same first muscle the
// same way (compound for compound, isolation for isolation), the ones he has
// actually logged ahead of the ones he has not. Each carries his last visit
// on it, so the card can show a weight he has done instead of a guess.
// Between July and December he wrote nine notes that a machine was taken or
// a lift hurt; every one was a free-text swap the card then had no numbers for.
// His most recent night on a lift: done under its own id, or banked as a
// swap in another slot under its name (a tonight-only swap is filed under
// the slot it replaced, with `as` = this lift's name).
function lastAsAlternate(history, id, name) {
  const sorted = sortedHistory(history);
  for (let i = sorted.length - 1; i >= 0; i--) {
    for (const ex of sorted[i].exercises) {
      if (!ex.sets?.length) continue;
      if ((ex.id === id && asOf(ex) === null) || (typeof ex.as === 'string' && sameLiftName(ex.as, name))) return { entry: sorted[i], ex };
    }
  }
  return null;
}

export function alternatesFor(plan, slot, history, { limit = 6, exclude = [] } = {}) {
  const me = exMeta(plan, slot.id);
  const first = me.muscles?.primary?.[0] ?? null;
  const out = [];
  const seen = new Set([slot.id, ...exclude]);
  const add = (id, picked) => {
    if (seen.has(id)) return;
    const m = plan.exercises?.[id];
    if (!m) return;
    seen.add(id);
    const last = lastAsAlternate(history, id, m.name ?? id);
    out.push({ id, name: m.name ?? id, picked, bodyweight: !!m.bodyweight, last: last ? { date: last.entry.date, gym: last.entry.gym ?? null, sets: performedOrder(last.ex.sets) } : null });
  };
  for (const id of Array.isArray(slot.alternates) ? slot.alternates : []) add(id, true);
  if (first) {
    const pool = Object.entries(plan.exercises ?? {})
      .filter(([id, m]) => !seen.has(id) && m?.muscles?.primary?.[0] === first && (m.compound === true) === (me.compound === true))
      .map(([id]) => id);
    const loggedAt = (id) => lastAsAlternate(history, id, plan.exercises[id]?.name ?? id)?.entry.date ?? '';
    pool.sort((a, b) => loggedAt(b).localeCompare(loggedAt(a)));
    for (const id of pool) { if (out.length >= limit) break; add(id, false); }
  }
  return out.slice(0, Math.max(limit, out.filter((a) => a.picked).length));
}

// Most recent performance that carries the lifter's own note — per-exercise
// notes resurface on the card the next time the exercise comes up.
export function lastNotedPerformance(history, exId) {
  const sorted = sortedHistory(history);
  for (let i = sorted.length - 1; i >= 0; i--) {
    const ex = sorted[i].exercises.find((x) => x.id === exId);
    if (ex && ex.note && String(ex.note).trim()) return { entry: sorted[i], ex };
  }
  return null;
}

export function performances(history, sessionType, exId, limit = Infinity, opts = {}) {
  const want = wants(opts);
  const out = [];
  const sorted = sortedHistory(history);
  for (let i = sorted.length - 1; i >= 0 && out.length < limit; i--) {
    const e = sorted[i];
    if (e.session_type !== sessionType) continue;
    const ex = e.exercises.find((x) => x.id === exId);
    if (ex && ex.sets.length && movementOk(ex, want)) out.push({ entry: e, ex });
  }
  return out.reverse();
}

export function topSet(sets) {
  let best = null;
  for (const s of sets) {
    if (s.reps < 1) continue;
    if (!best || s.weight > best.weight || (s.weight === best.weight && s.reps > best.reps)) best = s;
  }
  return best;
}

// All-time best working weight (ignores 0-rep misses), across every session type.
export function allTimeBest(history, exId, opts = {}) {
  const want = wants(opts);
  let best = null;
  for (const e of history) {
    if (e.supplemental || !e.exercises) continue; // conditioning entries hold no lifts
    for (const x of e.exercises) {
      if (x.id !== exId || !movementOk(x, want)) continue;
      const t = topSet(x.sets);
      if (t && (!best || t.weight > best.weight)) best = t;
    }
  }
  return best;
}

// ——— Progression ———

// Double progression trigger: every set hit the top of the rep range.
export function progressionMet(sets, repMax) {
  return sets.length > 0 && sets.every((s) => s.reps >= repMax);
}

// Logged nights carry the id of the phase they were banked in. When the
// trainer writes its own calendar, older nights still carry plan.json's ids,
// so a night's phase is looked up in BOTH calendars (effectivePlan keeps the
// signed one as `signedPhases`), and the history fence (calibration start)
// always comes from the signed calendar: a new calendar must never erase the
// nights before it.
function deloadPhaseIds(plan) {
  return [...plan.phases, ...(plan.signedPhases ?? [])].filter((p) => p.type === 'deload').map((p) => p.id);
}

function calibrationStart(plan) {
  const cal = plan.signedPhases ?? plan.phases;
  const c = cal.find((p) => p.type === 'calibration');
  return c ? c.start : cal[0].start;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Last session's sets, in the order they were PERFORMED. Edited sets restamp
// `at`, so the stored array order can put the heaviest set first — copying
// that index-by-index prescribed 157.5 / 142.5 / 150 the day after a clean
// ascending ramp. Chronology is the truth when every set carries a timestamp.
export function performedOrder(sets) {
  const s = [...sets];
  if (s.length > 1 && s.every((q) => q.at)) s.sort((a, b) => a.at - b.at);
  return s;
}

// Never prescribe a weight LOWER than an earlier set of the same exercise.
// A logged 30 / 37.5 / 30 was one night's mid-session experiment; echoing the
// dip back as next session's target (the "weights went up then down" ask the
// user rightly flagged) turns a one-off into a template. The envelope keeps
// deliberate ramps and flattens only the dips: 30 / 37.5 / 37.5.
function envelopeUp(sets) {
  let run = -Infinity;
  return sets.map((q) => {
    if (!(q.weight > 0)) return q;
    run = Math.max(run, q.weight);
    return { ...q, weight: run };
  });
}

const normalizeSets = (sets) => envelopeUp(performedOrder(sets));

// Best qualifying top set of this exercise in any OTHER session type since
// `afterDate` (or since calibration when the slot has no same-day history).
// Qualifying = reps meet THIS slot's rep floor, so a heavy triple on a
// strength day never inflates a 15-rep day. Deload entries lift light on
// purpose and never speak here; supplemental entries are already fenced.
export function crossDayBest(plan, history, sessionType, slot, afterDate = null) {
  // Same fence as the rest of the load chain: a substitute done on another
  // day is not proof about THIS slot's movement.
  const want = exMeta(plan, slot.id)?.as ?? null;
  const skip = deloadPhaseIds(plan);
  const since = calibrationStart(plan);
  let best = null;
  for (const e of sortedHistory(history)) {
    if (e.session_type === sessionType) continue;
    if (e.date < since) continue;
    // STRICTLY older is excluded — same-date work is not. This user trains
    // two sessions on one calendar date (2026-01-10, 2026-02-13), and a `<=`
    // fence silently threw that evidence away while the Mission screen
    // promised "progress on one day carries to every other day it appears".
    // Date-only granularity can't order two same-day sessions, so trust the
    // heavier proof: applyCross only ever raises, never lowers.
    if (afterDate && e.date < afterDate) continue;
    if (skip.includes(e.phase)) continue;
    const ex = e.exercises.find((x) => x.id === slot.id);
    if (!ex || asOf(ex) !== (typeof want === 'string' && want.trim() ? want.trim() : null)) continue;
    for (const s of ex.sets) {
      if (!(s.weight > 0) || (s.reps ?? 0) < slot.repMin) continue;
      if (!best || s.weight > best.weight || (s.weight === best.weight && e.date > best.date)) {
        best = { weight: s.weight, reps: s.reps, date: e.date, sessionType: e.session_type };
      }
    }
  }
  return best;
}

// ——— Coach directives: the daily trainer review ———
// The daily trainer agent commits data/coach/latest.json. Its overrides drive
// the prefills ONLY while the review is fresh — the moment a session is
// logged that the trainer hasn't seen, every override expires and the
// standing rules take back over (and the UI says so). While fresh, the
// trainer's sets land exactly as written (2026-12-07: the trainer is free).

// A packet is fresh only while BOTH hold: nothing has been logged that the
// trainer hasn't seen, AND it isn't stale by the calendar. Without the age
// bound, a rest week (or a missed run of morning reviews) let a weeks-old
// review keep driving tonight's numbers under a banner claiming it had read
// everything — including straight through a phase boundary into a deload.
export const COACH_MAX_AGE_DAYS = 3;

export function coachFresh(history, coach, today = null) {
  if (!coach?.reviewed_through) return false;
  if (sortedHistory(history).some((e) => e.date > coach.reviewed_through)) return false;
  const now = today ?? new Date().toLocaleDateString('sv-SE');
  const written = coach.date ?? coach.reviewed_through;
  const age = Math.round((new Date(now + 'T12:00') - new Date(written + 'T12:00')) / 86400000);
  return age <= COACH_MAX_AGE_DAYS;
}

// The phase a review was written for. The packet names it (review.block.phase,
// which validate-coach.mjs pins to the calendar on the packet's date); an
// older packet that doesn't is read by its date.
export function coachPhaseFor(plan, coach) {
  const id = coach?.review?.block?.phase ?? null;
  const named = id ? plan.phases.find((p) => p.id === id) : null;
  if (named) return named;
  const written = coach?.date ?? coach?.reviewed_through ?? null;
  return written ? phaseForDate(plan, written).phase : null;
}

// A phase locked by hand used to set the trainer's packet aside whenever the
// lock's phase type differed from the packet's. validate-coach pins every
// packet to the CALENDAR phase, so under a lock to Meso 3 no packet written
// for the 25 November lighter week, the 2 December assessment or prep could
// ever reach the card: from 25 November to 6 December he trained the app's
// own build card and wrote notes against its numbers on 5 and 6 December.
// The trainer's fresh packet now wins over a lock, with one exception: a lock
// to a DELOAD is him asking for a lighter week, and a build packet must not
// overrule that. Without a lock, the types must still agree.
export function coachPhaseMatches(plan, coach, phaseInfo) {
  const written = coachPhaseFor(plan, coach);
  if (!written || !phaseInfo?.phase) return true;
  if (written.type === phaseInfo.phase.type) return true;
  if (phaseInfo.override) return phaseInfo.phase.type !== 'deload';
  return false;
}

function coachOverrideFor(coach, sessionType, exId) {
  return coach?.overrides?.find?.((o) => o.exercise === exId && (!o.session || o.session === sessionType)) ?? null;
}

// The one weight a prescription asks on every set (see prescribe).
export function workingWeight(sets, repMin) {
  const performed = (sets ?? []).filter((q) => q.weight > 0 && q.reps > 0);
  if (!performed.length) return null;
  const inRange = performed.filter((q) => q.reps >= repMin);
  const n = new Map();
  for (const q of inRange) n.set(q.weight, (n.get(q.weight) ?? 0) + 1);
  const twice = [...n].filter(([, c]) => c >= 2).map(([w]) => w);
  if (twice.length) return Math.max(...twice);
  const pool = inRange.length ? inRange : performed;
  return Math.max(...pool.map((q) => q.weight));
}

// Builds the pre-filled targets for one exercise slot of a session template.
// Returns { sets: [{weight, reps}], basis, prevTop, note, increment, pct,
// cross, coach }. `coach` (optional) is the daily trainer review packet.
export function prescribe(plan, history, sessionType, slot, phaseInfo, coach = null) {
  const { phase } = phaseInfo;
  const inc = increment(plan, slot.id);
  const meta = exMeta(plan, slot.id);
  const nSets = phase?.type === 'deload' ? Math.max(1, Math.round(slot.sets * (phase.setFactor ?? 0.6))) : slot.sets;
  const mk = (w, r) => Array.from({ length: nSets }, () => ({ weight: w, reps: r }));
  // The trainer's word comes first, while the review is fresh.
  // Bodyweight slots USED to be excluded here on the grounds that there was
  // "nothing to prescribe but reps". There is: the plank went 60s → 45s and
  // the recovery seat wrote "your card will still say 60 because I cannot set
  // a timed hold from here" in two consecutive reviews. It was right, and the
  // hole was here. A bodyweight override carries weight 0 and the reps (or
  // seconds) it wants; the cap has nothing to do on it.
  if (coach && coachFresh(history, coach, phaseInfo?.date ?? null) && coachPhaseMatches(plan, coach, phaseInfo)) {
    const o = coachOverrideFor(coach, sessionType, slot.id);
    const shaped = o && Array.isArray(o.sets) && o.sets.length && o.sets.every((s) => s.reps > 0
      && (meta.bodyweight ? (s.weight ?? 0) === 0 : s.weight > 0));
    if (shaped) {
      // AS WRITTEN. Until 7 Dec the app capped a raise at two steps over his
      // best, clamped reps at 30, cut the set count to the deload budget and
      // to the slot's count + 2. Each was the app second-guessing the trainer;
      // he wants the trainer free and the app to carry out what it wrote.
      const sets = o.sets.map((s) => ({
        weight: meta.bodyweight ? 0 : s.weight,
        reps: Math.round(s.reps),
        ...(typeof s.note === 'string' && s.note.trim() ? { note: s.note.trim() } : {}),
      }));
      return {
        sets,
        basis: 'coach',
        prevTop: null,
        coach: {
          reason: o.reason ?? null,
          date: coach.date ?? coach.reviewed_through ?? null,
          // the panel's disagreement on THIS lift, if the room split on it
          dissent: coach.dissent?.find?.((d) => d.exercise === slot.id) ?? null,
        },
      };
    }
  }

  if (meta.bodyweight) {
    const last = lastPerformance(history, sessionType, slot.id, { sinceDate: calibrationStart(plan), as: meta.as ?? null });
    // Anchor on the BEST set of the last visit, not whichever happened to be
    // logged first — a 9,8,10 day proved 10, and that's the bar to hold.
    const reps = last ? clamp(topSet(last.ex.sets)?.reps ?? slot.repMin, slot.repMin, slot.repMax) : slot.repMin;
    return { sets: mk(0, reps), basis: 'bodyweight', prevTop: null };
  }

  if (phase?.type === 'calibration') {
    if (slot.seed == null) return { sets: mk(null, slot.repMin), basis: 'verify', prevTop: null, note: slot.seedNote };
    const bo = backoffInfo(slot.seed, phase.loadFactor ?? 0.9, increment(plan, slot.id, slot.seed) || inc);
    return { sets: mk(bo.weight, slot.repMin), basis: 'calibration', prevTop: slot.seed, pct: bo.pct };
  }

  // Fenced on the movement: `as` is what he does in this slot at this gym, and
  // a night logged under a different one is a different exercise (see
  // lastPerformance). Without this the Calf Press slot progressed off a
  // kettlebell swing.
  const fence = { sinceDate: calibrationStart(plan), skipPhases: phase?.type === 'deload' ? [] : deloadPhaseIds(plan), as: meta.as ?? null };
  const last = lastPerformance(history, sessionType, slot.id, fence);

  if (phase?.type === 'deload') {
    const baseSets = last ? normalizeSets(last.ex.sets) : slot.seed != null ? mk(slot.seed, slot.repMin) : null;
    if (!baseSets) return { sets: mk(null, slot.repMin), basis: 'verify', prevTop: null, note: slot.seedNote };
    const factor = phase.loadFactor ?? 0.8;
    // A deload cuts SET COUNT, and the sets it must keep are the working ones.
    // Indexing a ramp from the front kept the warm-ups and threw the top set
    // away — so a 155/185/205/205 night deloaded to 120/145 while the label
    // underneath claimed "140 lb = 78% of 205", arithmetic that was simply
    // false. Take the last nSets of the (ascending) base instead.
    const off = Math.max(0, baseSets.length - nSets);
    const sets = Array.from({ length: nSets }, (_, i) => {
      const src = baseSets[Math.min(i + off, baseSets.length - 1)];
      return {
        weight: src.weight > 0 ? backoffInfo(src.weight, factor, increment(plan, slot.id, src.weight) || inc).weight : src.weight,
        reps: slot.repMin,
      };
    });
    // pct describes the TOP set — a ramped base means every set carries its
    // own ratio, and the headline should match the heaviest bar of the day.
    const top = topSet(baseSets);
    return { sets, basis: 'deload', prevTop: top?.weight ?? null, pct: top ? backoffInfo(top.weight, factor, increment(plan, slot.id, top.weight) || inc).pct : null };
  }

  // The floor set elsewhere in the rotation: face pulls close four different
  // days, chest press lives on both push days, leg work repeats — progress
  // made on ANY of them since this slot's own last visit carries over instead
  // of each day type climbing its own blind silo.
  const cross = meta.bodyweight ? null
    : crossDayBest(plan, history, sessionType, slot, last?.entry.date ?? null);
  const applyCross = (sets, prevTop, source = null) => {
    const top = Math.max(0, ...sets.map((s) => s.weight ?? 0));
    if (!cross || cross.weight <= top) return null;
    // Shift the whole shape up so the TOP set lands on the proven weight — a
    // deliberate ramp stays a ramp, a flat prescription stays flat.
    const delta = cross.weight - top;
    // A zero-weight set inside a real shape is an anomaly (saved without a
    // weight) — leave it alone rather than teleport it to the day's top. Only
    // the all-zero shape (a verify slot) adopts the cross weight wholesale.
    return {
      sets: top > 0
        ? sets.map((s) => ({ ...s, weight: s.weight > 0 ? roundW(s.weight + delta) : s.weight }))
        : sets.map((s) => ({ ...s, weight: cross.weight })),
      basis: 'cross',
      prevTop,
      cross,
      // carried so the card never falls back to an UNFENCED "most recent"
      // lookup and labels a deload night as this day's last visit
      ...(source ? { source } : {}),
    };
  };

  if (!last) {
    if (slot.seed == null) {
      const lifted = applyCross(mk(0, slot.repMin), null);
      if (lifted) return lifted; // real recent work beats "verify" every time
      return { sets: mk(null, slot.repMin), basis: 'verify', prevTop: null, note: slot.seedNote };
    }
    const seeded = mk(slot.seed, slot.repMin);
    return applyCross(seeded, null) ?? { sets: seeded, basis: 'seed', prevTop: null, note: slot.seedNote };
  }

  const prev = normalizeSets(last.ex.sets);
  const prevTop = topSet(prev)?.weight ?? null;
  // ONE WORKING WEIGHT. The card used to copy the shape of the last visit and
  // add a step to every set, so a night he ramped (smith incline 170, 185,
  // 190, 190 on 5 December) came back as a staircase, and a night he dropped
  // the weight (crossover 17.5, 15.5, 15.5) came back as three sets at 17.5.
  // On 5 December he wrote "Why are we doing this weird step up of weight
  // across the four sets", and the trainer's assessment asks one weight on
  // every set. The working weight is the heaviest weight he moved for at
  // least the bottom of the slot's rep range on TWO or more sets (a set short
  // of the range was a try; one heavy set followed by a drop, like the 6 Dec
  // row at 112.5 then 105, 105, is not yet his working weight). A pure ramp
  // with every weight once works from its heaviest in-range set; if nothing
  // reached the range, the heaviest weight he logged.
  const performed = performedOrder(last.ex.sets).filter((q) => q.weight > 0 && q.reps > 0);
  const workW = workingWeight(performed, slot.repMin);
  const work = workW == null ? [] : performed.filter((q) => q.weight === workW);
  const once = work.length < 2;
  // Progression: every set at the working weight reached the top of the
  // range, and he did at least as many sets that night as the slot asks
  // (2-of-4 at the top is an unfinished night, not a trigger). A weight he
  // did only once (the top of a ramp) earns no raise until he has done it on
  // more than one set — unless the slot itself asks a single set.
  const grow = phase?.type !== 'prep' && prev.length >= slot.sets
    && work.length >= Math.min(2, slot.sets) && progressionMet(work, slot.repMax);
  // Smashing the ceiling by 2+ reps on every working set earns a double jump,
  // but only on compounds: +10 on a deadlift is ~4%, +10 on a curl is a form
  // breakdown waiting to happen.
  const rungs = grow && meta.compound === true && work.every((q) => q.reps >= slot.repMax + 2) ? 2 : 1;
  const jump = (workW != null ? increment(plan, slot.id, workW) : inc) * rungs;
  const lastPhase = plan.phases.find((p) => p.id === last.entry.phase) ?? plan.signedPhases?.find((p) => p.id === last.entry.phase);
  const fromCalibration = lastPhase?.type === 'calibration';
  // Progressing out of calibration returns at least to the seed, but only if
  // the calibration top actually landed at its reduced ask.
  const seedEarned = fromCalibration && slot.seed != null && prevTop != null
    && prevTop >= backoffInfo(slot.seed, lastPhase?.loadFactor ?? 0.9, increment(plan, slot.id, slot.seed) || inc).weight;
  // THE REP ASK while the weight holds: one rep more than his weakest set at
  // the working weight, inside the slot's range. Asking the top of the range
  // on every set took neck flexion from 12 to 20 reps and the crossover from
  // 12 to 15 on 5 December ("From 12 reps to 20 reps?!?!?"). One rep a visit
  // still walks him to the top of the range, which is what earns the raise.
  // Prep holds by design and asks exactly what he matched last time. A weight
  // done only once asks those reps again, now on every set.
  const minWork = work.length ? Math.min(...work.map((q) => q.reps)) : slot.repMin;
  const heldReps = phase?.type === 'prep' || once
    ? clamp(minWork, slot.repMin, slot.repMax)
    : clamp(minWork + 1, slot.repMin, slot.repMax);
  // A lift on a gym's step grid (a 20 lb selectorized leg press) lands on it.
  const onGrid = (w) => (meta.stepGrid && inc > 0 ? roundW(Math.round(w / inc) * inc) : w);
  let sets;
  if (workW == null) {
    // Nothing loaded was logged (every set saved without a weight): leave the
    // anomaly where it is rather than invent a working weight.
    sets = Array.from({ length: nSets }, () => ({ weight: prev[prev.length - 1]?.weight ?? null, reps: slot.repMin }));
  } else if (grow) {
    let w = onGrid(roundW(workW + jump));
    if (seedEarned) w = Math.max(w, slot.seed);
    sets = Array.from({ length: nSets }, () => ({ weight: w, reps: slot.repMin }));
  } else {
    // Held: the weight he logged, to the decimal.
    sets = Array.from({ length: nSets }, () => ({ weight: workW, reps: heldReps }));
  }
  const newTop = Math.max(0, ...sets.map((s) => s.weight ?? 0));
  // The visit these numbers were actually built from — carried out whole so
  // the card can display THAT session rather than re-deriving "most recent"
  // with a different fence and contradicting itself.
  const source = { date: last.entry.date, entry: last.entry, ex: last.ex };
  // Per-set rises, so a MIXED shape (set 1 climbs, the top two hold) can't
  // be labelled "weight holds" while set 1 in fact went up. Zero only when
  // nothing moved at all.
  const rose = grow ? Math.max(0, ...sets.map((q) => (q.weight ?? 0) - (workW ?? 0))) : 0;
  const base = {
    sets,
    basis: grow ? 'progress' : phase?.type === 'prep' ? 'hold' : 'repeat',
    // the working weight the card's sentence talks about, not a one-off top
    prevTop: workW ?? prevTop,
    increment: grow && workW != null ? +Math.max(rose, newTop - workW).toFixed(2) : 0,
    source,
  };
  if (phase?.type === 'prep') return base; // prep holds — no cross-day raises either
  return applyCross(sets, workW ?? prevTop, source) ?? base;
}

// Every slot of a session, prescribed — the whole night's numbers in one
// call, so a preview screen shows EXACTLY what the session screen will
// prefill (same function, same fences) instead of a second, drifting guess.
export function previewSession(plan, history, sessionType, phaseInfo, coach = null) {
  const session = plan.sessions[sessionType];
  if (!session) return [];
  return session.exercises.map((slot) => {
    const rx = prescribe(plan, history, sessionType, slot, phaseInfo, coach);
    const meta = exMeta(plan, slot.id);
    // TWO distinct facts, never conflated: the visit this day's numbers were
    // built from, and any work done since on another day. Showing only the
    // latter under a sentence about the former put three different sessions
    // on one card and made the app look broken (it was).
    // rx.source is authoritative — it is the entry prescribe actually read,
    // through prescribe's own fences (calibration cutoff, deload skip). The
    // unfenced fallback only runs for bases that read no prior visit.
    const sameDay = rx.source ?? lastPerformance(history, sessionType, slot.id, {});
    const anywhere = lastPerformanceAnywhere(history, slot.id);
    const other = anywhere && anywhere.entry !== sameDay?.entry ? anywhere : null;
    return {
      id: slot.id,
      name: meta.name,
      bodyweight: !!meta.bodyweight,
      repMin: slot.repMin, repMax: slot.repMax, repUnit: slot.repUnit ?? null,
      superset: slot.superset ?? null,
      rest: slot.rest ?? 90,
      inc: increment(plan, slot.id) || 2.5,
      unit: unitFor(plan, slot.id),
      as: meta.as ?? null, // what he actually does in this slot at this gym
      sets: rx.sets,
      basis: rx.basis,
      prevTop: rx.prevTop ?? null,
      bump: rx.increment ?? 0,
      pct: rx.pct ?? null,
      note: rx.note ?? null,
      cue: typeof slot.note === 'string' && slot.note.trim() ? slot.note.trim() : null, // the trainer's words on the slot
      cross: rx.cross ?? null,
      coachRx: rx.coach ?? null,
      srcDate: rx.source?.date ?? null,
      stalled: isStalled(plan, history, sessionType, slot),
      // this day's own last visit — the one the standing rules copied from.
      // Sets are shown in the order they were PERFORMED (the order the engine
      // read them in), never raw array order, or the strip and the
      // prescription describe different nights.
      last: sameDay ? {
        date: sameDay.entry.date,
        session: sameDay.entry.session_type,
        gym: sameDay.entry.gym ?? null,
        sets: performedOrder(sameDay.ex.sets),
        note: sameDay.ex.note ?? null,
        deload: deloadPhaseIds(plan).includes(sameDay.entry.phase),
      } : null,
      // the same lift done SINCE then on a different day, if any
      other: other ? {
        date: other.entry.date,
        session: other.entry.session_type,
        gym: other.entry.gym ?? null,
        sets: performedOrder(other.ex.sets),
        note: other.ex.note ?? null,
        newer: !sameDay || other.entry.date > sameDay.entry.date,
        deload: deloadPhaseIds(plan).includes(other.entry.phase),
        sameType: other.entry.session_type === sessionType,
      } : null,
    };
  });
}

// ——— Stall detection ———

// A stall is judged on ONE machine: the nights logged at the gym of the newest
// night. On 2026-11-17 the label called his New York chest press stalled by
// comparing it with 165 for 10 on the Warsaw machine; five lifts that were
// climbing at New York wore the label. An unlabelled gym (null) is its own
// group — it is never assumed to be the same room as a named one.
function atNewestGym(perfs) {
  if (!perfs.length) return perfs;
  const gym = perfs[perfs.length - 1].entry.gym ?? null;
  return perfs.filter((p) => (p.entry.gym ?? null) === gym);
}

// 3 sessions without progression on a lift → flag. A weight increase or a
// met progression-trigger on the newest performance clears it.
export function isStalled(plan, history, sessionType, slot) {
  const since = calibrationStart(plan);
  const perfs = atNewestGym(performances(history, sessionType, slot.id, Infinity, { as: exMeta(plan, slot.id).as ?? null })
    .filter((p) => p.entry.date >= since && !deloadPhaseIds(plan).includes(p.entry.phase)));
  if (perfs.length < 3) return false;
  const recent = perfs.slice(-4);
  const tops = recent.map((p) => topSet(p.ex.sets) ?? { weight: 0, reps: 0 });
  // Progress means beating the best the window has already seen — weight up,
  // or reps up at that same best weight. Merely climbing back to a weight
  // already lifted (100 → 95 → 100 → 95) is the same ground twice, not
  // progress, so the adjacent up-tick doesn't count.
  let best = tops[0];
  let increased = false;
  for (let i = 1; i < tops.length; i++) {
    const t = tops[i];
    if (t.weight > best.weight || (t.weight === best.weight && t.reps > best.reps)) {
      increased = true;
      best = t;
    }
  }
  if (increased) return false;
  // A trigger that keeps firing while the bar never moves is not a lift on
  // the verge of progress — it's a lift going nowhere with the light stuck
  // green. Fixed rep slots (15/15) meet the trigger every single session, so
  // without this check the flag could never fire on them at all.
  const run = recent.slice(-3);
  const runTops = tops.slice(-3);
  const trapped = runTops.every((t) => t.weight === runTops[0].weight)
    && run.every((p) => progressionMet(p.ex.sets, slot.repMax));
  return trapped || !progressionMet(recent[recent.length - 1].ex.sets, slot.repMax);
}

export function stalledLifts(plan, history) {
  const out = [];
  for (const [type, session] of Object.entries(plan.sessions)) {
    for (const slot of session.exercises) {
      if (exMeta(plan, slot.id).bodyweight) continue;
      if (isStalled(plan, history, type, slot)) {
        out.push({ sessionType: type, id: slot.id, name: exMeta(plan, slot.id).name });
      }
    }
  }
  return out;
}

// What a stall actually looks like, for a screen that REPORTS it instead of
// issuing orders about it. The Mission tab used to answer a stall with "Swap
// variations at the next deload" — an instruction the athlete has no control
// to carry out (structural changes only happen by accepting a trainer
// proposal), and one that contradicted what his trainers had actually called.
// Returns the weight the top set keeps landing on and how many sessions in
// the window have sat there, so the screen can state the fact and name who is
// handling it.
export function stallDetail(plan, history, sessionType, exId) {
  const since = calibrationStart(plan);
  const perfs = atNewestGym(performances(history, sessionType, exId, Infinity, { as: exMeta(plan, exId).as ?? null })
    .filter((p) => p.entry.date >= since && !deloadPhaseIds(plan).includes(p.entry.phase)));
  const recent = perfs.slice(-4);
  if (!recent.length) return null;
  const tops = recent.map((p) => ({ date: p.entry.date, ...(topSet(p.ex.sets) ?? { weight: 0, reps: 0 }) }));
  const weight = Math.max(...tops.map((t) => t.weight));
  const at = tops.filter((t) => t.weight === weight);
  return { weight, sessions: at.length, dates: at.map((t) => t.date), lastDate: tops[tops.length - 1].date };
}

// ——— PR detection ———

export function isPR(history, exId, weight, reps, opts = {}) {
  if (reps < 1 || !weight) return false;
  const best = allTimeBest(history, exId, opts);
  return !best || weight > best.weight;
}

// Best reps ever achieved at exactly this weight (rep-PR detection).
export function isRepPR(history, exId, weight, reps, opts = {}) {
  if (!weight || reps < 1) return false;
  const want = wants(opts);
  let best = null;
  for (const e of history) {
    if (e.supplemental || !e.exercises) continue; // conditioning entries hold no lifts
    for (const x of e.exercises) {
      if (x.id !== exId || !movementOk(x, want)) continue;
      for (const s of x.sets) {
        if (s.weight === weight && s.reps >= 1) best = Math.max(best ?? 0, s.reps);
      }
    }
  }
  return best != null && reps > best;
}

// ——— Input validation (warn, never block) ———

// Back-off phases lift light ON PURPOSE; reading their history (or judging
// their inputs) at face value is how a deload poisons a month of averages.
const loadFactorOf = (phase) => {
  if (phase?.type === 'deload') return phase.loadFactor ?? 0.8;
  if (phase?.type === 'calibration') return phase.loadFactor ?? 0.9;
  return 1;
};

export function validateSet(plan, history, exId, weight, reps, { phase = null, prescribed = null, prescribedReps = null, repUnit = null } = {}) {
  const warnings = [];
  const meta = exMeta(plan, exId);
  // The reps the trainer asked for are never a typo, and seconds, minutes or
  // metres are not reps (2026-12-07: a 50-rep set is the trainer's call).
  if (!meta.timed && !repUnit && reps !== prescribedReps && reps > (plan.rules.validation.maxReps ?? 30)) {
    warnings.push({ code: 'reps', msg: `${reps} reps — check the entry` });
  }
  if (!meta.bodyweight && (weight === 0 || weight == null)) {
    warnings.push({ code: 'zero', msg: 'Weight is 0 on a loaded exercise' });
  }
  // A weight the engine itself prescribed cannot be a typo — the app never
  // second-guesses its own ask, whatever the history looks like. (Legacy
  // imports can't be normalized away — per-hand vs per-pair logging, gym
  // changes — so this immunity is the only guard that always holds.)
  const rxImmune = prescribed != null && weight === prescribed;
  if (weight > 0 && !meta.bodyweight && !rxImmune) {
    const tops = [];
    const sorted = sortedHistory(history);
    for (let i = sorted.length - 1; i >= 0 && tops.length < (plan.rules.validation.trailingSessions ?? 5); i--) {
      const e = sorted[i];
      const ex = e.exercises.find((x) => x.id === exId);
      const t = ex && topSet(ex.sets);
      // each top set is read through ITS OWN phase's factor, so a 140 lb
      // deload single stands in the average as the 175 lb lift it represents;
      // legacy/unknown phases pass through at face value.
      if (t) tops.push(t.weight / loadFactorOf(plan.phases.find((q) => q.id === e.phase) ?? plan.signedPhases?.find((q) => q.id === e.phase)));
    }
    if (tops.length >= 3) {
      const avg = tops.reduce((a, b) => a + b, 0) / tops.length;
      // ...and the expectation bends to the CURRENT phase: in a deload week
      // the right weight IS 20% lighter, so that's the yardstick.
      const factor = loadFactorOf(phase);
      const expect = avg * factor;
      const dev = Math.abs(weight - expect) / expect;
      if (dev > (plan.rules.validation.deviationPct ?? 25) / 100) {
        // show percent against the SAME rounded number we display, so the
        // arithmetic in the message checks out by hand — in the unit the
        // lift is shown in, or the sentence quotes a number the card never shows
        const unit = unitFor(plan, exId);
        const shown = (lb) => Math.round(unit === 'kg' ? toKg(lb) : lb);
        const expShown = shown(expect);
        const wShown = unit === 'kg' ? toKg(weight) : weight;
        const pct = Math.round((Math.abs(wShown - expShown) / expShown) * 100);
        const dir = wShown < expShown ? 'lighter' : 'heavier';
        const msg = factor === 1
          ? `${pct}% ${dir} than your recent top sets (avg ${expShown} ${unit})`
          : `${pct}% ${dir} than expected for ${phase.type} (~${expShown} ${unit} = ${Math.round(factor * 100)}% of your ${shown(avg)} ${unit} average)`;
        warnings.push({ code: 'dev', msg });
      }
    }
  }
  return warnings;
}
