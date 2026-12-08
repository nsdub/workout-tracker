// The day log (2026-12-08): what happens outside the gym — the morning
// weigh-in, the day's steps — plus the trainer's conditioning prescription
// (cardio and steps) and the week's cardio from the log. Prep runs on these;
// before this file the app had nowhere to weigh in except the end of a gym
// night, and the only cardio target on screen was the app's own old rule.
//
// Pure functions over plain data, shared by the app and the dossier.
import { weekKey } from './util.js';

// The day file lives at data/body/<date>.json:
//   { date, weight?: lb, weighed_at?: ms, steps?: whole number, note? }
export const dayPath = (date) => `data/body/${date}.json`;

const posNum = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
const text = (v) => typeof v === 'string' && v.trim() ? v.trim() : null;

// The trainer's `conditioning` block in program.json, read leniently: what is
// readable is shown exactly as written, what is not is dropped (the gate says
// why). Null when the trainer has set nothing — the app then shows no target
// of its own.
export function normalizeConditioning(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
  const steps = Number.isInteger(c.steps_per_day) && c.steps_per_day > 0 ? c.steps_per_day : null;
  const cardio = (Array.isArray(c.cardio) ? c.cardio : [])
    .filter((x) => x && typeof x === 'object' && text(x.what))
    .map((x) => ({
      what: text(x.what),
      minutes: posNum(x.minutes) ? x.minutes : null,
      per_week: posNum(x.per_week) ? x.per_week : null,
      note: text(x.note),
      // the lift id of a slot that delivers this cardio inside a workout
      exercise: text(x.exercise),
    }));
  const out = { steps_per_day: steps, cardio, weigh_in: text(c.weigh_in), note: text(c.note) };
  return steps || cardio.length || out.weigh_in || out.note ? out : null;
}

// Every logged weigh-in, oldest first: { date, lb }.
export function weighIns(days) {
  return Object.values(days ?? {})
    .filter((d) => d && /^\d{4}-\d{2}-\d{2}$/.test(d.date ?? '') && posNum(d.weight))
    .map((d) => ({ date: d.date, lb: d.weight }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

const shift = (iso, n) => {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return d.toLocaleDateString('sv-SE');
};
const mean = (a) => (a.length ? a.reduce((t, x) => t + x, 0) / a.length : null);
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

// The scale trend: the average of the last 7 days' weigh-ins against the 7
// before. A single morning swings by water; the weekly average is the number
// a fat-loss decision reads. Null figures where there is nothing to average.
export function bodyTrend(days, today) {
  const all = weighIns(days).filter((w) => w.date <= today);
  const inRange = (from, to) => all.filter((w) => w.date >= from && w.date <= to).map((w) => w.lb);
  const thisWk = inRange(shift(today, -6), today);
  const prevWk = inRange(shift(today, -13), shift(today, -7));
  const avg7 = mean(thisWk);
  const prev7 = mean(prevWk);
  return {
    last: all.at(-1) ?? null,
    avg7: r1(avg7), n7: thisWk.length,
    prev7: r1(prev7), nPrev7: prevWk.length,
    change: avg7 != null && prev7 != null ? r1(avg7 - prev7) : null,
    recent: all.filter((w) => w.date >= shift(today, -27)),
  };
}

// Cardio done in today's ISO week: every logged cardio session (the
// supplemental `…-cardio*.json` nights), plus each lifting night on which a
// slot the trainer named in conditioning.cardio[].exercise was done.
// `minuteSlots` holds the lift ids whose slot counts minutes (repUnit "min"),
// so their reps add to the minutes.
export function cardioWeek(history, today, rx = null, { minuteSlots = new Set() } = {}) {
  const wk = weekKey(today);
  const inWeek = (history ?? []).filter((e) => e && weekKey(e.date ?? '') === wk);
  const list = inWeek.filter((e) => e.supplemental && e.conditioning);
  let minutes = list.reduce((t, e) => t + (posNum(e.conditioning.mins) ? e.conditioning.mins : 0), 0);
  let sessions = list.length;
  const linked = new Set((rx?.cardio ?? []).map((c) => c.exercise).filter(Boolean));
  for (const e of inWeek) {
    if (e.supplemental) continue;
    for (const x of e.exercises ?? []) {
      if (!linked.has(x.id)) continue;
      const done = (x.sets ?? []).filter((q) => posNum(q.reps));
      if (!done.length) continue;
      sessions++;
      if (minuteSlots.has(x.id)) minutes += done.reduce((t, q) => t + q.reps, 0);
    }
  }
  return { sessions, minutes, list };
}

// Steps logged in today's ISO week: days with a count, and their average.
export function stepsWeek(days, today) {
  const wk = weekKey(today);
  const list = Object.values(days ?? {}).filter((d) => d && Number.isInteger(d.steps) && d.steps >= 0 && weekKey(d.date) === wk);
  return { days: list.length, avg: list.length ? Math.round(mean(list.map((d) => d.steps))) : null };
}

// His most recent bodyweight of either kind: a morning weigh-in from the day
// log or a weight entered at the gym on a night. { date, lb, when } or null.
export function lastBodyweight(history, days) {
  const all = [
    ...(history ?? []).filter((e) => e && posNum(e.bodyweight)).map((e) => ({ date: e.date, lb: e.bodyweight, when: 'night' })),
    ...weighIns(days).map((w) => ({ ...w, when: 'morning' })),
  ].sort((a, b) => a.date.localeCompare(b.date) || (a.when === 'morning' ? 1 : -1));
  return all.at(-1) ?? null;
}
