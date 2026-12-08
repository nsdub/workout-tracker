import { toKg } from './engine.js';

export const $ = (sel, root = document) => root.querySelector(sel);

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// Weights render without trailing .0 and with .5/.25 kept (172.5 stays 172.5)
export function fmtW(w) {
  if (w == null || Number.isNaN(w)) return '—';
  return Number.isInteger(w) ? String(w) : String(Math.round(w * 100) / 100);
}

// A stored weight (always lb) shown in the unit the machine reads in. The
// kg figure is rounded to two decimals so a typed 52.5 comes back as 52.5,
// not 52.49999. Pass unit 'kg' or 'lb'; anything else reads as lb.
export function fmtWU(w, unit = 'lb') {
  if (w == null || Number.isNaN(w)) return '—';
  if (unit === 'kg') return fmtW(Math.round(toKg(w) * 100) / 100);
  return fmtW(w);
}

// Same, with the unit written after it — "52.5 kg", "185 lb".
export const fmtWUnit = (w, unit = 'lb') => (w == null || Number.isNaN(w) ? '—' : `${fmtWU(w, unit)} ${unit === 'kg' ? 'kg' : 'lb'}`);

export function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function fmtDate(iso, { year = false } = {}) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}${year ? ` ’${String(y).slice(2)}` : ''}`;
}

export function monthLabel(iso) {
  const [y, m] = iso.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

export function dayParts(iso) {
  const [, m, d] = iso.split('-').map(Number);
  return { mon: MONTHS[m - 1].toUpperCase(), day: d };
}

export function daysBetween(a, b) {
  return Math.round((new Date(b + 'T12:00') - new Date(a + 'T12:00')) / 86400000);
}

// ISO week key for the cardio checkboxes, e.g. "2026-W29"
export function weekKey(iso) {
  const d = new Date(iso + 'T12:00');
  const day = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - day + 3);
  const firstThu = new Date(d.getFullYear(), 0, 4);
  const fday = (firstThu.getDay() + 6) % 7;
  firstThu.setDate(firstThu.getDate() - fday + 3);
  const week = 1 + Math.round((d - firstThu) / (7 * 86400000));
  return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`;
}

// How long a night ran: the WORKING WINDOW, first logged set to last. That is
// the only span the app actually measures, and it is the same window the
// results card's "typical set — work · rest" line already reports over.
//
// `startedAt` is when the session card was OPENED, which is not when the
// lifting started — he browses the night at lunch and lifts at four. Two
// releases in a row preferred it and printed a wall-clock lie: "1505 minutes
// in the world" for a resumed draft, then 274 minutes for a 49-minute Legs B
// on 2026-07-30 (card opened 12:23 PM, first set 4:08 PM, last set 4:56 PM).
// A 6-hour ceiling was bolted on after the first one and sailed straight past
// the second, because 274 < 360. The ceiling was never the bug — preferring
// the draft's birth was. `startedAt` is now ignored entirely.
//
// Returns null when there is nothing to measure (fewer than two timestamped
// sets, or a span so wide it is a resumed draft rather than a night). The
// card prints "—" instead of inventing a number.
export function sessionMins(startedAt, ats, end = Date.now()) {
  const stamps = (ats ?? []).filter((t) => Number.isFinite(t));
  if (stamps.length < 2) return null;
  const span = Math.round((Math.max(...stamps) - Math.min(...stamps)) / 60000);
  return span > 360 ? null : Math.max(1, span);
}

// Map a raw GitHub error onto a sentence a human can act on — the toast must
// name the real blocker, never shrug. Null in, null out.
export function syncErrorHint(raw) {
  if (!raw) return null;
  const s = String(raw);
  if (/\b40[13]\b/.test(s)) return 'GitHub token expired or rejected — update it in the Systems console';
  if (/\b404\b/.test(s) || /repo not found/i.test(s)) return 'Repo not found — check the name and token scope';
  return s.slice(0, 120);
}

// iOS Safari/PWA has no navigator.vibrate — but since 17.4, toggling a
// switch-style checkbox fires the system haptic. A hidden label+input pair,
// created once on first use, is the whole trick.
let hapticSwitch = null;
function makeHapticSwitch() {
  if (typeof document === 'undefined' || !document.body) return null;
  const label = document.createElement('label');
  label.setAttribute('aria-hidden', 'true');
  label.style.cssText = 'position:fixed;top:-99px;left:-99px;width:1px;height:1px;opacity:0;pointer-events:none;';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.setAttribute('switch', '');
  input.tabIndex = -1;
  label.appendChild(input);
  document.body.appendChild(label);
  hapticSwitch = label;
  return label;
}

export function haptic(pattern = 10) {
  if (globalThis.__p3Haptics === false) return;
  try {
    // Android / anything with the real API: unchanged.
    if (navigator.vibrate) { navigator.vibrate(pattern); return; }
    // iOS fallback — only inside a real user gesture (background timer ticks
    // must never throw or fire ghost haptics), capped at 3 pulses so a long
    // celebration pattern doesn't machine-gun the Taptic engine.
    if (!navigator.userActivation?.isActive) return;
    const el = hapticSwitch ?? makeHapticSwitch();
    if (!el) return;
    const arr = Array.isArray(pattern) ? pattern : [pattern];
    let at = 0;
    let fired = 0;
    for (let i = 0; i < arr.length && fired < 3; i += 2) {
      if (at === 0) el.click();
      else setTimeout(() => { try { el.click(); } catch { /* gone */ } }, at);
      fired += 1;
      at += (Number(arr[i]) || 0) + (Number(arr[i + 1]) || 0);
    }
  } catch { /* unsupported */ }
}

// One night's prescribed sets as a line a lifter can read at a glance.
// Identical sets collapse ("3 × 160 × 10"); a ramp lists every rung
// ("155×8 · 185×8 · 205×8"), because the ramp IS the instruction.
// What a slot counts besides reps (2026-12-08: the trainer has unlimited range
// in what it prescribes, so a carry in metres or ten minutes of posing is a
// slot like any other). Absent = reps.
export const REP_UNITS = {
  sec: { short: 's', label: 'sec', word: 'seconds' },
  min: { short: ' min', label: 'min', word: 'minutes' },
  m: { short: ' m', label: 'm', word: 'metres' },
  yd: { short: ' yd', label: 'yd', word: 'yards' },
};
export const repShort = (u) => REP_UNITS[u]?.short ?? '';
export const repLabel = (u) => REP_UNITS[u]?.label ?? 'reps';
export const repWord = (u) => REP_UNITS[u]?.word ?? 'reps';

export function fmtSetLine(sets, { repUnit = null, bodyweight = false, unit = 'lb' } = {}) {
  if (!sets?.length) return '—';
  const reps = (r) => `${r}${repShort(repUnit)}`;
  const wt = (w) => (bodyweight || !w ? 'BW' : `${fmtWU(w, unit)}`);
  const same = sets.every((s) => s.weight === sets[0].weight && s.reps === sets[0].reps);
  if (same) {
    const w = sets[0].weight;
    return bodyweight || !w
      ? `${sets.length} × ${reps(sets[0].reps)}`
      : `${sets.length} × ${wt(w)} × ${reps(sets[0].reps)}`;
  }
  return sets.map((s) => (s.weight == null ? `?×${reps(s.reps)}` : `${wt(s.weight)}×${reps(s.reps)}`)).join(' · ');
}

// Rough clock for a whole session: every set costs its rest plus ~40s of
// work. Labelled "≈" everywhere it shows — it is a planning aid, not a promise.
export function estimateMins(rows) {
  const secs = rows.reduce((n, r) => n + r.sets.length * ((r.rest ?? 90) + 40), 0);
  return Math.max(1, Math.round(secs / 60));
}

// Split a session's logged sets into REAL rest vs REAL work, using the
// work-start bell (restEndedAt) stamped on each set. The rest timer is global —
// one pill — so the rest before a set began when the PREVIOUS set (any exercise)
// was logged, and the bell marks where that rest ended and the set began:
//   rest = bell − previous set's time,  work = this set's time − bell.
// Sets with no bell (first set of the night, straight-into-superset, or history
// logged before this was captured) are skipped, never guessed. Returns null when
// too few sets carry timing to say anything honest. Medians, so one bathroom
// break doesn't distort the picture. mmss() formats the seconds as M:SS.
export function restWorkStats(exercises) {
  const all = (exercises ?? [])
    .flatMap((x) => x.sets ?? [])
    .filter((s) => s.at)
    .sort((a, b) => a.at - b.at);
  const rests = [];
  const works = [];
  for (let i = 1; i < all.length; i++) {
    const s = all[i];
    const R = s.restEndedAt;
    if (R == null || R < all[i - 1].at || R > s.at) continue; // can't split — skip
    rests.push((R - all[i - 1].at) / 1000);
    works.push((s.at - R) / 1000);
  }
  if (rests.length < 2) return null;
  const med = (a) => {
    const b = [...a].sort((x, y) => x - y);
    const m = b.length >> 1;
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  };
  const sum = (a) => a.reduce((n, v) => n + v, 0);
  return {
    n: rests.length,
    restMed: Math.round(med(rests)),
    workMed: Math.round(med(works)),
    restTotal: Math.round(sum(rests)),
    workTotal: Math.round(sum(works)),
  };
}

export function mmss(sec) {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

export const ICONS = {
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.6 4.5L19 7.5"/></svg>',
  chev: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M9 6l6 6-6 6"/></svg>',
  back: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M15 6l-6 6 6 6"/></svg>',
  plus: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  bar: '<svg viewBox="0 0 24 24"><path d="M4 12h2.2M17.8 12H20M7 8.5v7M17 8.5v7M9.5 12h5" stroke-linecap="round"/></svg>',
};
