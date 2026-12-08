// MISSION CONTROL — rebuilt from empty 2026-08-16 at the athlete's order.
// The old deck stacked eleven cards with no ranking; this one has five
// zones, ordered by what he needs while standing in a gym:
//   1 COMMAND DECK   where am I in the campaign (phase, week, show, nights)
//   2 WAITING ON YOU decisions the trainers are blocked on (only when real)
//   3 FLIGHT PLAN    the next seven days
//   3b WEIGH STATION morning weight, steps, cardio against the trainer's prescription
//   4 THE HANGAR     the six workouts, one tap to any card
//   5 THE CAMPAIGN   the star map, folded behind a tap instead of mid-page
// Everything else — the rulebook, sync, device switches — is two buttons at
// the bottom. Nothing on this page scrolls past a decision to reach a fact.
import { $, esc, fmtW, fmtWU, fmtWUnit, todayStr, fmtDate, daysBetween, haptic, syncErrorHint } from '../util.js';
import { store } from '../store.js';
import * as engine from '../engine.js';
import { flushQueue, pullRemote } from '../github.js';
import { optionSheet, confirmSheet, openSheet, toast, numpadSheet, ICONS } from '../components.js';
import { normalizeConditioning, bodyTrend, cardioWeek, stepsWeek, lastBodyweight } from '../body.js';
import { connectSheet, handleSeedFile, rebaseDraft } from './session.js';
import { applyWorld, universeOf, returnWorld } from '../worlds.js';
import { sfx } from '../audio.js';
import { pushStatus, enablePush, disablePush } from '../push.js';
import { previewSheet, coachSetAside } from './preview.js';
import { changeLine, recentChanges, openProgramSheet } from '../program.js';

let root = null;

const PHASE_HUE = { calibration: '#3adcc8', build: '#ffd24a', deload: '#8f6fdc', assessment: '#ff5d7a', prep: '#ff9a5c' };

export function render(el) {
  root = el;
  applyWorld('cb');
  const plan = store.livePlan();
  if (!plan) return renderEmpty();

  const today = todayStr();
  const info = engine.phaseForDate(plan, today, store.settings.phaseOverride);
  const stalls = engine.stalledLifts(plan, store.history);

  root.innerHTML = `
    <div class="space-title">Mission Control</div>
    ${commandDeck(plan, info, today)}
    ${programCard()}
    ${weighStation(today)}
    ${beaconCard(plan, stalls)}
    ${flightPlan(plan, today)}
    ${hangar(plan)}
    ${campaignCard(plan, info, today)}
    <div class="mc-foot">
      <button class="mc-foot-btn" id="mc-rules">${ICONS.gauge} The rulebook</button>
      <button class="mc-foot-btn" id="mc-console"><i class="mc-dot ${store.syncStatus()}"></i>Console · ${statusLabel()}${store.queue.length ? ` / ${store.queue.length} queued` : ''}</button>
    </div>
    <p class="mc-version">APP ${esc(self.PROTOCOL_VERSION || 'dev')} · PLAN V${plan.version} · ${esc(plan.updated)}</p>`;

  wire(plan, info);
}

function renderEmpty() {
  root.onclick = null;
  root.innerHTML = `
    <div class="space-title">Mission Control</div>
    <div class="mc-deck" style="text-align:center">
      <div class="mc-phase-name" style="margin-bottom:6px">No mission loaded</div>
      <div class="mc-line">Connect the repo or import the seed bundle and the whole campaign lights up.</div>
      <div style="display:flex;flex-direction:column;gap:9px;margin-top:14px">
        <button class="btn primary" id="mc-connect">Connect GitHub</button>
        <button class="btn quiet" id="mc-import">Import seed bundle</button>
        <input type="file" id="mc-file" accept=".json" hidden>
      </div>
    </div>`;
  $('#mc-connect', root).addEventListener('click', connectSheet);
  $('#mc-import', root).addEventListener('click', () => $('#mc-file', root).click());
  $('#mc-file', root).addEventListener('change', handleSeedFile);
}

// ——— 1 · THE COMMAND DECK ———
// One panel answers "where am I": the phase as a living star, the week bar,
// and two dials — days to the show, lifting nights this week. The dials
// count LIFTING nights only (engine.sortedHistory fences out conditioning;
// counting cardio once made this read an impossible 7/6).
function commandDeck(plan, info, today) {
  const show = plan.show || { date: '2027-03-01', label: 'the show' };
  const showDays = Math.max(0, daysBetween(today, show.date));
  const last7 = engine.sortedHistory(store.history).filter((e) => daysBetween(e.date, today) < 7).length;
  const dials = `
    <div class="mc-dials">
      <div class="mc-dial"><b class="num">${showDays}</b><i>days to ${esc(show.label)}</i></div>
      <div class="mc-dial"><b class="num">${last7}<u>/${Math.round(engine.sessionsPerWeek(plan))}</u></b><i>nights this week</i></div>
    </div>`;

  if (!info.phase) {
    const first = plan.phases[0];
    const days = daysBetween(today, first.start);
    return `<div class="mc-deck">
      <div class="mc-phase-name">Standby</div>
      <div class="mc-line">${esc(first.name)} ignition ${fmtDate(first.start)} — <b class="num">${days}</b> day${days === 1 ? '' : 's'} out</div>
      ${dials}
    </div>`;
  }

  const p = info.phase;
  const hue = PHASE_HUE[p.type] ?? '#8a9ac8';
  const total = daysBetween(p.start, p.end) + 1;
  const done = Math.min(total, Math.max(0, daysBetween(p.start, today) + 1));
  const left = Math.max(0, daysBetween(today, p.end));
  const upcoming = plan.phases.find((q) => q.start > p.start);
  return `<div class="mc-deck">
    <div class="mc-phase">
      <span class="mc-orb" style="--c:${hue}"></span>
      <div class="mc-phase-t">
        <span class="mc-phase-name">${esc(p.name)}</span>
        <span class="mc-phase-sub">week ${info.week} of ${info.weeks}${info.override ? ' · manual lock' : ''}</span>
      </div>
      ${info.override ? '<button class="mc-unlock" id="mc-unlock">release</button>' : ''}
    </div>
    ${p.note ? `<div class="mc-line" style="margin-top:7px">${esc(p.note)}</div>` : ''}
    <div class="mc-track" style="--c:${hue}"><i style="width:${Math.round((done / total) * 100)}%"></i></div>
    <div class="mc-line"><b class="num">${left}</b> day${left === 1 ? '' : 's'} left${upcoming ? ` — then ${esc(upcoming.name)}, ${fmtDate(upcoming.start)}` : ''}</div>
    ${dials}
  </div>`;
}

// ——— 2 · THE PROGRAM ———
// What the trainer changed and why. Nothing here waits on him (v88: the
// trainer sets the program); the card shouts only while there are changes
// this phone has not shown him yet, then settles into one quiet line.
function programCard() {
  const p = store.program;
  if (!p) return '';
  const unseen = store.unseenProgramChanges().filter((c) => c.kind !== 'snapshot');
  const recent = recentChanges(14);
  if (!unseen.length) {
    return `<div class="mc-card">
      <div class="mc-line">Program v${p.version}, set by your trainer ${esc(fmtDate(p.date))}${recent.length ? ` · ${recent.length} change${recent.length === 1 ? '' : 's'} in the last two weeks` : ' · unchanged for two weeks'}.
      <button class="mc-inline" id="mc-program">What changed</button></div>
    </div>`;
  }
  return `<div class="mc-wait">
    <h3>Your trainer changed the program</h3>
    <div class="mc-line" style="margin-bottom:4px">${unseen.length === 1 ? 'One change' : `${unseen.length} changes`} you have not read yet.</div>
    ${unseen.slice(0, 5).map((c) => `<div class="mc-wait-line">${changeLine(c)}</div>`).join('')}
    ${unseen.length > 5 ? `<div class="mc-wait-line">…and ${unseen.length - 5} more</div>` : ''}
    <button class="btn primary" id="mc-program" style="margin-top:10px">Read why</button>
  </div>`;
}

// ——— 3 · DISTRESS BEACONS ———
// A stall is the TRAINERS' problem: the athlete has no control that changes
// the program, so the beacon names who owns the lift and what they last
// called, and never issues an instruction he cannot execute.
function beaconCard(plan, stalls) {
  if (!stalls.length) return '';
  return `<div class="mc-beacon">
    <b>⚠ Distress beacons</b>
    ${stalls.map((s) => {
      const d = engine.stallDetail(plan, store.history, s.sessionType, s.id);
      return `<span>${esc(s.name)} <i>(${esc(s.sessionType)})</i>${d ? ` — top set stuck at <span class="num">${fmtWUnit(d.weight, engine.unitFor(plan, s.id))}</span> for ${d.sessions} session${d.sessions === 1 ? '' : 's'}` : ''}</span>
      <span class="mc-beacon-sub">${stallOwner(s)}</span>`;
    }).join('')}
  </div>`;
}

function stallOwner(s) {
  const coach = store.coach;
  const fresh = !!coach && engine.coachFresh(store.history, coach, todayStr());
  const o = fresh
    ? (coach.overrides ?? []).find((x) => x.exercise === s.id && (!x.session || x.session === s.sessionType))
    : null;
  const day = s.sessionType.replace(/([AB])$/, ' $1');
  if (o?.sets?.length) {
    const u = store.plan ? engine.unitFor(store.livePlan(), s.id) : 'lb';
    return `Your trainers set ${esc(o.sets.map((q) => `${fmtWU(q.weight, u)}×${q.reps}`).join(', '))}${u === 'kg' ? ' kg' : ''} for your next ${esc(day)}.`;
  }
  return `Your trainers see this every morning — they set this lift on ${esc(day)} days.`;
}

// ——— 4 · THE FLIGHT PLAN ———
// The next seven days. Honest "Today": once tonight is banked, rotationNext has
// already advanced, so the banked night shows dimmed-and-checked and the
// live rows start at Tomorrow (never relabeling tomorrow's session "Today").
function flightPlan(plan, today) {
  const next = engine.nextSession(plan, store.history, { override: store.settings.dayOverride, coach: store.coach, today });
  const rows = [];
  const label = (off) => {
    if (off === 0) return 'Today';
    if (off === 1) return 'Tomorrow';
    const dt = new Date(today + 'T12:00:00');
    dt.setDate(dt.getDate() + off);
    return dt.toLocaleDateString('en-US', { weekday: 'long' });
  };
  // each row carries its REAL date so the preview resolves that night's
  // phase (a deload-week night previewed "for today" showed build weights)
  const dateOf = (off) => {
    const dt = new Date(today + 'T12:00:00');
    dt.setDate(dt.getDate() + off);
    return dt.toLocaleDateString('sv-SE');
  };
  let d = 0;
  const banked = [...store.history].reverse().find((e) => e.date === today && !e.supplemental);
  if (banked) {
    const t = banked.session_type;
    rows.push(`<div class="mc-day done" style="--c:${universeOf(t)?.swatch ?? '#8a9ac8'}"><span class="mc-day-l">Today</span><span class="mc-day-s">${esc(plan.sessions[t]?.name ?? t)}</span><span class="mc-day-ok">✓ banked</span></div>`);
    d = 1;
  }
  let idx = plan.rotation.indexOf(next);
  if (idx < 0) {
    // Tonight is off the rotation (a trainer steer or his pin): show it, then
    // carry on from where the rotation itself stands.
    rows.push(`<div class="mc-day tappable" role="button" tabindex="0" data-t="${esc(next)}" data-when="${esc(label(d))}" data-date="${dateOf(d)}" style="--c:${universeOf(next)?.swatch ?? '#8a9ac8'}"><span class="mc-day-l">${label(d)}</span><span class="mc-day-s">${esc(plan.sessions[next]?.name ?? next)}</span><span class="mc-day-go">${ICONS.chevR}</span></div>`);
    d++;
    idx = Math.max(0, plan.rotation.indexOf(engine.rotationNext(plan, store.history)));
  }
  while (rows.length < 7) {
    const t = plan.rotation[idx];
    rows.push(`<div class="mc-day tappable" role="button" tabindex="0" data-t="${t}" data-when="${esc(label(d))}" data-date="${dateOf(d)}" style="--c:${universeOf(t)?.swatch}"><span class="mc-day-l">${label(d)}</span><span class="mc-day-s">${esc(plan.sessions[t]?.name ?? t)}</span><span class="mc-day-go">${ICONS.chevR}</span></div>`);
    if (idx === plan.rotation.length - 1 && rows.length < 7) {
      d++;
      rows.push(`<div class="mc-day rest"><span class="mc-day-l">${label(d)}</span><span class="mc-day-s dim">${ICONS.moon} rest day</span></div>`);
    }
    idx = (idx + 1) % plan.rotation.length;
    d++;
  }

  return `<div class="mc-card">
    <h3>The flight plan</h3>
    <div class="mc-days" id="mc-days">${rows.slice(0, 7).join('')}</div>
    ${store.settings.dayOverride ? `<div class="mc-line" style="margin-top:8px"><b>Set by hand:</b> tonight is ${esc(plan.sessions[store.settings.dayOverride]?.name ?? store.settings.dayOverride)}. Log it and the order continues from there.</div>` : ''}
    <div class="mc-line dim" style="margin-top:8px">Train daily and this is the order. Rest any day — it pauses, nothing is skipped.</div>
    <button class="btn quiet" id="mc-day-set" style="margin-top:10px">Set tonight’s workout</button>
  </div>`;
}

const shiftDay = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return d.toLocaleDateString('sv-SE'); };

// ——— 3b · THE WEIGH STATION (2026-12-08) ———
// Everything outside the gym that prep runs on: the morning weigh-in and its
// weekly trend, the day's steps, the week's cardio — each against what the
// trainer prescribed in program.json `conditioning`, and only that. The app
// sets no target of its own (the old "fuel cells" card printed plan.json's
// 2–3× easy cardio rule, which the trainer could not change, and vanished in
// prep).
function weighStation(today) {
  const rx = normalizeConditioning(store.program?.conditioning);
  const trend = bodyTrend(store.days, today);
  const todayDay = store.days[today] ?? {};
  const steps = stepsWeek(store.days, today);
  const live = store.livePlan();
  const minuteSlots = new Set(Object.values(live?.sessions ?? {}).flatMap((x) => x.exercises).filter((x) => x.repUnit === 'min').map((x) => x.id));
  const cw = cardioWeek(store.history, today, rx, { minuteSlots });
  const signed = (v) => `${v > 0 ? '+' : v < 0 ? '−' : '±'}${fmtW(Math.abs(v))}`;
  const anyBw = lastBodyweight(store.history, store.days);
  const n = (k) => `${k} weigh-in${k === 1 ? '' : 's'}`;
  const trendLine = trend.avg7 != null
    ? `7-day average <b>${fmtW(trend.avg7)} lb</b> (${n(trend.n7)})${trend.change != null ? ` · ${signed(trend.change)} lb on the week before (${n(trend.nPrev7)})` : ''}`
    : trend.last ? `No morning weigh-in in the last 7 days · last ${fmtW(trend.last.lb)} lb on ${esc(fmtDate(trend.last.date))}`
      : anyBw ? `No morning weigh-ins yet · last bodyweight ${fmtW(anyBw.lb)} lb, entered at the gym on ${esc(fmtDate(anyBw.date))}` : 'No weigh-ins yet.';
  const cardioRx = rx?.cardio?.length
    ? rx.cardio.map((c) => `<div class="mc-ws-rx">${esc(c.what)}${c.minutes ? ` · ${c.minutes} min` : ''}${c.per_week ? ` · ${c.per_week}× a week` : ''}${c.note ? `<span class="dim"> — ${esc(c.note)}</span>` : ''}</div>`).join('')
    : '';
  // "of N" only when the trainer gave one cardio line with a weekly count:
  // two lines may be alternatives, and adding them would double the target.
  const rxWeekly = rx?.cardio?.length === 1 ? rx.cardio[0].per_week : null;
  const yesterday = shiftDay(today, -1);
  const missedYesterday = store.days[yesterday]?.steps == null;
  return `<div class="mc-card mc-ws">
    <h3>The weigh station</h3>
    <div class="mc-ws-row">
      <button class="mc-ws-big tappable" id="mc-weigh" aria-label="Log this morning’s weight">
        <span class="mc-ws-k">Morning weight</span>
        <span class="mc-ws-v num">${todayDay.weight ? `${fmtW(todayDay.weight)}<u>lb</u>` : '<i>weigh in</i>'}</span>
        <span class="mc-ws-s">${todayDay.weight ? '✓ today · tap to fix' : 'today'}</span>
      </button>
      <button class="mc-ws-big tappable" id="mc-steps" aria-label="Log today’s steps">
        <span class="mc-ws-k">Steps today</span>
        <span class="mc-ws-v num">${todayDay.steps != null ? todayDay.steps.toLocaleString('en-US') : '<i>log</i>'}</span>
        <span class="mc-ws-s">${rx?.steps_per_day ? `trainer: ${rx.steps_per_day.toLocaleString('en-US')} a day` : 'no target set'}</span>
      </button>
    </div>
    ${sparkline(trend.recent, today)}
    <div class="mc-line">${trendLine}</div>
    ${rx?.weigh_in ? `<div class="mc-line dim">Trainer: ${esc(rx.weigh_in)}</div>` : ''}
    ${missedYesterday ? `<button class="mc-inline" id="mc-steps-y" style="margin:2px 0 6px">＋ yesterday’s steps</button>` : ''}
    ${steps.days ? `<div class="mc-line dim">Steps this week: ${steps.avg.toLocaleString('en-US')} a day on average over ${steps.days} day${steps.days === 1 ? '' : 's'} logged</div>` : ''}
    <div class="mc-ws-cardio">
      <div class="mc-fuel-t">Cardio${rx?.cardio?.length ? ' — from your trainer' : ''}</div>
      ${cardioRx || '<div class="mc-line dim">Your trainer has set no cardio.</div>'}
      <div class="mc-fuel-row">
        <span class="mc-line">This week: <b>${cw.sessions}${rxWeekly ? ` of ${rxWeekly}` : ''}</b> session${cw.sessions === 1 && !rxWeekly ? '' : 's'}${cw.minutes ? `, ${cw.minutes} min` : ''}</span>
        <button class="mc-inline" id="mc-cardio-log">＋ log cardio</button>
      </div>
    </div>
    ${rx?.note ? `<div class="mc-line dim" style="margin-top:8px">Trainer: ${esc(rx.note)}</div>` : ''}
  </div>`;
}

// The last four weeks of weigh-ins as one line: each morning a dot, the
// line through them. Nothing drawn under two points.
function sparkline(points, today) {
  if (!points || points.length < 2) return '';
  // x runs from the first weigh-in shown to today; the labels sit in a left
  // gutter so they never cover a point.
  const W = 300, H = 56, P = 6, G = 34;
  const day = (iso) => Math.round((new Date(iso + 'T12:00:00') - new Date(today + 'T12:00:00')) / 86400000);
  const first = Math.min(day(points[0].date), -6);
  // the scale spans at least 1 lb, centred on the readings, and the labels
  // print the scale's own ends so a dot always sits where its label says
  const lbs = points.map((p) => p.lb);
  const mid = (Math.min(...lbs) + Math.max(...lbs)) / 2;
  const half = Math.max((Math.max(...lbs) - Math.min(...lbs)) / 2, 0.5);
  const lo = Math.round((mid - half) * 10) / 10, hi = Math.round((mid + half) * 10) / 10, span = hi - lo;
  const xy = points.map((p) => [G + ((day(p.date) - first) / -first) * (W - G - P), P + (1 - (p.lb - lo) / span) * (H - 2 * P)]);
  return `<svg class="mc-ws-spark" viewBox="0 0 ${W} ${H}" role="img" aria-label="Weigh-ins over the last four weeks, ${fmtW(lo)} to ${fmtW(hi)} lb">
    <polyline points="${xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')}"/>
    ${xy.map(([x, y]) => `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3"/>`).join('')}
    <text x="0" y="${P + 4}">${fmtW(hi)}</text><text x="0" y="${H - P + 3}">${fmtW(lo)}</text>
  </svg>`;
}

function weighInSheet() {
  const opened = todayStr();
  const already = store.days[opened]?.weight ?? null;
  const last = lastBodyweight(store.history, store.days);
  const rx = normalizeConditioning(store.program?.conditioning);
  // Opens EMPTY unless today already has a weigh-in (then it edits it): a
  // prefilled number saved by a stray tap would be a weigh-in he never took.
  const lastTxt = last ? `last ${fmtW(last.lb)} lb on ${fmtDate(last.date)}${last.when === 'night' ? ' at the gym' : ''}` : 'type this morning’s weight';
  numpadSheet({
    title: already ? 'Fix this morning’s weight' : 'Morning weight',
    sub: `${lastTxt}${rx?.weigh_in ? ` · Trainer: ${rx.weigh_in}` : ''}`,
    value: already ?? 0, unit: 'lb', step: 0.2, decimals: true, max: 600,
    onConfirm(v) {
      const lb = Math.round(v * 10) / 10;
      if (!(lb > 0) && !already) { toast('Nothing saved — type this morning’s weight', 'bad', 2600); return; }
      // the day is the day he confirms on (a sheet left open past midnight
      // files under the new day)
      const today = todayStr();
      store.upsertDay(today, lb > 0 ? { weight: lb, weighed_at: Date.now() } : { weight: null, weighed_at: null });
      haptic(10); sfx('objDone');
      toast(lb > 0 ? `Weigh-in saved — ${fmtW(lb)} lb · tomorrow’s review reads it` : 'Weigh-in cleared', 'ok', 3000);
    },
  });
}

// Steps are a running total, often entered the next morning: the sheet
// takes today or yesterday.
function stepsSheet(daysAgo = 0) {
  const today = shiftDay(todayStr(), -daysAgo);
  const rx = normalizeConditioning(store.program?.conditioning);
  numpadSheet({
    title: daysAgo ? `Steps yesterday, ${fmtDate(today)}` : 'Steps today',
    sub: rx?.steps_per_day ? `Trainer: ${rx.steps_per_day.toLocaleString('en-US')} a day` : 'from your phone or watch',
    value: store.days[today]?.steps ?? 0, unit: '', step: 500, decimals: false, max: 100000,
    onConfirm(v) {
      const n = Math.round(v);
      if (!(n > 0) && store.days[today]?.steps == null) return;
      store.upsertDay(today, { steps: n > 0 ? n : null });
      haptic(10); sfx('objDone');
      toast(n > 0 ? `Steps saved — ${n.toLocaleString('en-US')} ${daysAgo ? `on ${fmtDate(today)}` : 'today'}` : 'Steps cleared', 'ok', 2600);
    },
  });
}

// ——— 5 · THE HANGAR ———
// Six chunky tiles, each glowing its universe's color — not six slivers of
// mono text. Tap one, get the whole card: live prescriptions, not seeds.
function hangar(plan) {
  return `<div class="mc-card">
    <h3>The hangar</h3>
    <div class="mc-tiles" id="mc-tiles">
      ${plan.rotation.map((t) => `
      <button class="mc-tile" data-t="${t}" style="--c:${universeOf(t)?.swatch}">
        <b>${esc(plan.sessions[t]?.name ?? t)}</b>
        <i>${esc(universeOf(t)?.name)}</i>
      </button>`).join('')}
    </div>
  </div>`;
}

// ——— 6 · THE CAMPAIGN ———
// A one-glance strip of the whole road (every phase a dot, the show a
// ringed giant), with the full star map one tap away instead of a
// screen-tall SVG parked in the middle of the deck.
function campaignCard(plan, info, today) {
  const n = plan.phases.length;
  const W = 384, y = 30, x0 = 26, x1 = 322;
  const X = (i) => x0 + (i * (x1 - x0)) / n;
  const dots = plan.phases.map((p, i) => {
    const hue = PHASE_HUE[p.type] ?? '#8a9ac8';
    const isNow = info.phase?.id === p.id;
    const past = !isNow && p.end < today;
    return `
      ${isNow ? `<circle cx="${X(i)}" cy="${y}" r="12" fill="none" stroke="${hue}" stroke-width="1.6"><animate attributeName="r" values="10;15;10" dur="2.6s" repeatCount="indefinite"/><animate attributeName="opacity" values=".9;.2;.9" dur="2.6s" repeatCount="indefinite"/></circle>` : ''}
      <circle cx="${X(i)}" cy="${y}" r="7.5" fill="${hue}" opacity="${past ? 0.55 : 1}"/>
      ${past ? `<path d="M${X(i) - 3.4} ${y} l2.4 2.6 l4.6 -5.4" stroke="#101a36" stroke-width="2.2" fill="none" stroke-linecap="round"/>` : ''}`;
  }).join('');
  const show = plan.show || { date: '2027-03-01', label: 'the show' };
  return `<div class="mc-card">
    <h3>The campaign</h3>
    <svg class="mc-trail" viewBox="0 0 ${W} 60" aria-hidden="true">
      <line x1="${x0}" y1="${y}" x2="${x1}" y2="${y}" stroke="rgba(138,154,200,.35)" stroke-width="2" stroke-dasharray="3 6"/>
      ${dots}
      <circle cx="${x1 + 22}" cy="${y}" r="11" fill="#ff5d7a"/>
      <ellipse cx="${x1 + 22}" cy="${y}" rx="18" ry="5" fill="none" stroke="#ffd24a" stroke-width="2" transform="rotate(-14 ${x1 + 22} ${y})"/>
    </svg>
    <div class="mc-line">${info.phase ? `${esc(info.phase.name)} now — ` : ''}${esc(show.label)} lands ${fmtDate(show.date, { year: true })}.</div>
    <button class="btn quiet" id="mc-map" style="margin-top:10px">Open the star map</button>
  </div>`;
}

// The full map, in a sheet: the campaign as a winding orbit trail, every
// phase a planet, the show a ringed giant at the end of the line.
function starMapSheet() {
  const plan = store.livePlan();
  const today = todayStr();
  const info = engine.phaseForDate(plan, today, store.settings.phaseOverride);
  const show = plan.show || { date: '2027-03-01', label: 'the show' };
  const stepY = 88;
  const n = plan.phases.length + 1;
  const H = 60 + (n - 1) * stepY + 66;
  const X = (i) => (i % 2 === 0 ? 108 : 276);
  const Y = (i) => 56 + i * stepY;
  let trail = '';
  for (let i = 0; i < n - 1; i++) {
    const x1 = X(i), y1 = Y(i), x2 = X(i + 1), y2 = Y(i + 1);
    const past = plan.phases[i].end < today;
    trail += `<path d="M${x1} ${y1} C ${x1 + (x2 > x1 ? 70 : -70)} ${y1 + 36}, ${x2 + (x2 > x1 ? -70 : 70)} ${y2 - 36}, ${x2} ${y2}" fill="none" stroke="${past ? '#ffd24a' : 'rgba(138,154,200,.4)'}" stroke-width="2.6" ${past ? '' : 'stroke-dasharray="4 8"'}/>`;
  }
  const nodes = plan.phases.map((p, i) => {
    const x = X(i), y = Y(i);
    const isNow = info.phase?.id === p.id;
    const past = !isNow && p.end < today;
    const hue = PHASE_HUE[p.type] ?? '#8a9ac8';
    return `<g opacity="${past ? 0.65 : 1}">
      ${isNow ? `<circle cx="${x}" cy="${y}" r="24" fill="none" stroke="${hue}" stroke-width="2"><animate attributeName="r" values="22;30;22" dur="2.6s" repeatCount="indefinite"/><animate attributeName="opacity" values=".9;.15;.9" dur="2.6s" repeatCount="indefinite"/></circle>` : ''}
      <circle cx="${x}" cy="${y}" r="17" fill="${hue}"/>
      <circle cx="${x - 5}" cy="${y - 5}" r="4.4" fill="rgba(255,255,255,.4)"/>
      ${past ? `<path d="M${x - 6} ${y} l4.4 4.4 l8 -9" stroke="#101a36" stroke-width="3.4" fill="none" stroke-linecap="round"/>` : ''}
      <text x="${x + (i % 2 === 0 ? 30 : -30)}" y="${y - 2}" text-anchor="${i % 2 === 0 ? 'start' : 'end'}" class="mc-map-name">${esc(p.name.toUpperCase())}</text>
      <text x="${x + (i % 2 === 0 ? 30 : -30)}" y="${y + 13}" text-anchor="${i % 2 === 0 ? 'start' : 'end'}" class="mc-map-date">${fmtDate(p.start).toUpperCase()} – ${fmtDate(p.end).toUpperCase()}</text>
      ${isNow ? `<text x="${x}" y="${y - 32}" text-anchor="middle" class="mc-map-here">YOU ARE HERE</text>` : ''}
    </g>`;
  }).join('');
  const sx = X(n - 1), sy = Y(n - 1);
  openSheet(`
    <h2>The star map</h2>
    <div class="sub">The whole campaign, ${esc(show.label)} at the end of the line</div>
    <svg class="mc-map" viewBox="0 0 384 ${H}" xmlns="http://www.w3.org/2000/svg">
      ${Array.from({ length: 24 }, () => `<circle cx="${(Math.random() * 384).toFixed(0)}" cy="${(Math.random() * H).toFixed(0)}" r="${(Math.random() * 1.3 + 0.5).toFixed(1)}" fill="rgba(223,232,255,.5)"/>`).join('')}
      ${trail}${nodes}
      <g>
        <circle cx="${sx}" cy="${sy}" r="26" fill="#ff5d7a"/>
        <circle cx="${sx - 8}" cy="${sy - 8}" r="6" fill="rgba(255,255,255,.4)"/>
        <ellipse cx="${sx}" cy="${sy}" rx="42" ry="11" fill="none" stroke="#ffd24a" stroke-width="3.4" transform="rotate(-14 ${sx} ${sy})"/>
        <text x="${sx + ((n - 1) % 2 === 0 ? 52 : -52)}" y="${sy - 2}" text-anchor="${(n - 1) % 2 === 0 ? 'start' : 'end'}" class="mc-map-name big">${esc((show.label || 'THE SHOW').toUpperCase())}</text>
        <text x="${sx + ((n - 1) % 2 === 0 ? 52 : -52)}" y="${sy + 14}" text-anchor="${(n - 1) % 2 === 0 ? 'start' : 'end'}" class="mc-map-date">${fmtDate(show.date, { year: true }).toUpperCase()}</text>
      </g>
    </svg>
    <button class="btn quiet" id="mm-close" style="margin-top:10px">Close</button>`, {
    onOpen(sheet, close) { $('#mm-close', sheet).addEventListener('click', close); },
  });
}

// ——— wiring ———

function wire(plan, info) {
  root.onclick = null;
  $('#mc-program', root)?.addEventListener('click', openProgramSheet);
  $('#mc-unlock', root)?.addEventListener('click', () => applyPhaseOverride(null));
  $('#mc-day-set', root)?.addEventListener('click', dayOverrideSheet);
  $('#mc-map', root)?.addEventListener('click', starMapSheet);
  $('#mc-rules', root).addEventListener('click', rulebookSheet);
  $('#mc-console', root).addEventListener('click', () => consoleSheet(info));
  $('#mc-tiles', root)?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-t]');
    if (b) previewSheet(b.dataset.t, {});
  });
  $('#mc-days', root)?.addEventListener('click', (e) => {
    const row = e.target.closest('.mc-day.tappable');
    if (row) { haptic(4); previewSheet(row.dataset.t, { when: row.dataset.when, dateStr: row.dataset.date }); }
  });
  $('#mc-cardio-log', root)?.addEventListener('click', () => window.dispatchEvent(new CustomEvent('p3:log-cardio')));
  $('#mc-weigh', root)?.addEventListener('click', weighInSheet);
  $('#mc-steps', root)?.addEventListener('click', () => stepsSheet(0));
  $('#mc-steps-y', root)?.addEventListener('click', () => stepsSheet(1));
}

// ——— the rulebook ———
// Everything the deck used to say in prose, one tap away: who sets a
// weight, in order, and how far each machine steps. The increments are READ
// OFF THE PLAN — a hand-written version of that sentence has been wrong
// twice (fictional 2.5 lb cable grid; silently omitted 7.5 lb machines).
function rulebookSheet() {
  const plan = store.livePlan();
  const stall = plan.rules.stall.sessions;
  openSheet(`
    <h2>The rulebook</h2>
    <div class="sub">What decides a weight, in order</div>
    <div class="pv-list">
      <div class="pv-row"><div class="pv-head"><span class="pv-name">1 · Your trainer</span></div>
        <div class="pv-why">Every morning your trainer reads your entire log — every night, every lift's history, every muscle's weekly sets, your notes, your weigh-ins, steps and cardio — and decides the training toward the show: the program going forward, tonight's numbers, and any cardio and step targets, with a reason on every change and every card. A second coach then audits that review, and every finding is fixed, refuted with evidence, or handed to you as an open question. Three scripts check it before it can be committed: the app can read it, every number quoted is true to the program and the log, and every note you wrote is answered.</div></div>
      <div class="pv-row"><div class="pv-head"><span class="pv-name">2 · The app's fallback</span></div>
        <div class="pv-why">Used for a lift the trainer didn't set tonight, and for every lift when this morning's review is missing or stale or was written for a different kind of week than tonight's (your phase locked by hand to a deload, say). In a prep phase the weight holds. Otherwise: Hit the top of the rep range on every set → the lift goes up next visit. Miss it → same weight. Progress on one day carries to the same lift on every other day it appears. Same weight ${stall} sessions running lights a red beacon on the deck.</div></div>
      <div class="pv-row"><div class="pv-head"><span class="pv-name">3 · Your machines</span></div>
        <div class="pv-why">${incrementList(plan)}</div></div>
      <div class="pv-row"><div class="pv-head"><span class="pv-name">4 · You</span></div>
        <div class="pv-why">Tap any number to change it. What you actually log outranks every rule above and is what tomorrow's review reads. You do not approve program changes: the trainer makes them and this deck shows you what changed and why. If a change is wrong, do what you think is right and write a note — the next morning's review reads both.</div></div>
    </div>
    <button class="btn quiet" id="rb-close" style="margin-top:12px">Close</button>`, {
    onOpen(sheet, close) { $('#rb-close', sheet).addEventListener('click', close); },
  });
}

function incrementList(plan) {
  const groups = new Map(); // step label → Set(exercise names)
  for (const session of Object.values(plan.sessions)) {
    for (const slot of session.exercises) {
      const meta = engine.exMeta(plan, slot.id);
      if (meta.bodyweight) continue;
      const unit = engine.unitFor(plan, slot.id);
      const label = `by ${engine.incrementShown(plan, slot.id)} ${unit}`;
      if (!groups.has(label)) groups.set(label, new Set());
      groups.get(label).add(meta.name);
    }
  }
  // biggest group first, ties broken by label so the listing is stable;
  // every group is listed — nothing hides behind a "most lifts" summary
  return [...groups.entries()]
    .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
    .map(([label, names]) => {
      const cap = label.charAt(0).toUpperCase() + label.slice(1);
      return `<b>${esc(cap)}</b><br><span style="opacity:.75">${esc([...names].sort().join(', '))}</span>`;
    })
    .join('<br><br>');
}

// ——— the systems console ———

function statusLabel() {
  return { synced: 'OK', pending: 'pending', failed: 'FAILED', off: 'off' }[store.syncStatus()];
}

function consoleSheet(info) {
  openSheet(`
    <h2>Systems console</h2>
    <div class="sub">Uplink / device / data</div>
    <div class="card">
      <div class="kv"><span class="k">Repo</span><span class="v">${esc(store.settings.owner)}/${esc(store.settings.repo)}</span></div>
      <div class="kv"><span class="k">Token</span><button class="v" id="sc-token">${store.settings.token ? 'Update' : 'Add'}</button></div>
      <div class="kv"><span class="k">Sync status</span><span class="v ${store.syncStatus() === 'synced' ? 'ok' : store.syncStatus() === 'failed' ? 'bad' : ''}">${statusLabel()}</span></div>
      ${store.syncError() ? `<div class="kv"><span class="k" style="color:#ff5d7a">Error</span><span class="v" style="max-width:58%;white-space:normal">${esc(store.syncError())}</span></div>` : ''}
      <div class="kv"><span class="k">Queue</span><span class="v num">${store.queue.length}</span></div>
      <div class="kv"><span class="k">Sync now</span><button class="v" id="sc-sync">Run</button></div>
      <div class="kv"><span class="k">App update</span><button class="v" id="sc-update">Check now</button></div>
    </div>
    <div class="card">
      <div class="kv"><span class="k">Rest timer</span><button class="v" id="sc-rest">${store.settings.restTimer ? 'On' : 'Off'}</button></div>
      <div class="kv"><span class="k">Rest alerts</span><button class="v" id="sc-push">…</button></div>
      <div class="kv"><span class="k">Sound</span><button class="v" id="sc-sound">${store.settings.sound ? 'On' : 'Off'}</button></div>
      <div class="kv"><span class="k">Haptics</span><button class="v" id="sc-haptics">${store.settings.haptics ? 'On' : 'Off'}</button></div>
      <div class="kv"><span class="k">Phase override</span><button class="v" id="sc-phase">${info.override ? esc(info.phase.name) : 'Auto'}</button></div>
      <div class="kv"><span class="k">Import seed</span><button class="v" id="sc-import">File</button><input type="file" id="sc-file" accept=".json" hidden></div>
      <div class="kv"><span class="k">Export data</span><button class="v" id="sc-export">Download</button></div>
      <div class="kv"><span class="k">Reset device</span><button class="v" id="sc-reset" style="color:#ff5d7a">Reset</button></div>
    </div>`, {
    onOpen(sheet, close) {
      $('#sc-token', sheet).addEventListener('click', () => { close(); connectSheet(); });
      $('#sc-sync', sheet).addEventListener('click', async () => {
        close(); toast('Syncing…');
        await flushQueue({ force: true }); await pullRemote();
        if (store.syncStatus() === 'synced') return toast('All caught up', 'ok');
        toast(syncErrorHint(store.syncError()) ?? 'Still some pending', 'bad');
      });
      $('#sc-update', sheet).addEventListener('click', async () => {
        close();
        toast('Checking for a new version…');
        try {
          const reg = await navigator.serviceWorker.getRegistration();
          if (!reg) return toast(`No offline worker — running ${self.PROTOCOL_VERSION} straight from the network`, 'ok', 3400);
          await reg.update();
          if (reg.installing || reg.waiting) toast('Update found — installing now, it applies in a moment', 'ok', 3600);
          else toast(`You're on the latest (${self.PROTOCOL_VERSION})`, 'ok', 3000);
        } catch { toast('Could not check — are you online?', 'bad', 3000); }
      });
      $('#sc-rest', sheet).addEventListener('click', () => { store.saveSettings({ restTimer: !store.settings.restTimer }); close(); });
      // live status, resolved after the sheet paints (it asks the SW)
      pushStatus().then((s) => { const b = $('#sc-push', sheet); if (b) b.textContent = { on: 'On', off: 'Set up', blocked: 'Blocked', unsupported: 'N/A' }[s.state]; });
      $('#sc-push', sheet).addEventListener('click', () => { close(); pushSheet(); });
      $('#sc-sound', sheet).addEventListener('click', () => { store.saveSettings({ sound: !store.settings.sound }); sfx('tap'); close(); });
      $('#sc-haptics', sheet).addEventListener('click', () => { store.saveSettings({ haptics: !store.settings.haptics }); close(); });
      $('#sc-phase', sheet).addEventListener('click', () => { close(); phaseOverrideSheet(info); });
      $('#sc-import', sheet).addEventListener('click', () => $('#sc-file', sheet).click());
      $('#sc-file', sheet).addEventListener('change', (e) => { handleSeedFile(e); close(); });
      $('#sc-export', sheet).addEventListener('click', exportData);
      $('#sc-reset', sheet).addEventListener('click', () => {
        close();
        confirmSheet({
          title: 'Reset this device?',
          body: store.queue.length
            ? `<b>${store.queue.length} item(s) are NOT on GitHub yet and will be lost forever.</b> Export first. Data already synced is untouched.`
            : 'Clears everything local. Data already on GitHub is untouched.',
          confirmLabel: 'Reset', danger: true,
          onConfirm: () => store.resetLocal(),
        });
      });
    },
  });
}

// Rest alerts: paste the worker URL once, tap on, done. Every claim here is
// checked against live state — the switch only says On when a real
// subscription exists and the worker answered.
function pushSheet() {
  const url = store.settings.pushUrl ?? '';
  openSheet(`
    <h2>Rest alerts</h2>
    <div class="sub">A buzz when the rest is up — even locked, even in your pocket</div>
    <div class="card"><div class="mc-line" id="pa-state">Checking…</div></div>
    <div class="card">
      <div class="field"><label>Alarm worker URL</label>
        <input id="pa-url" value="${esc(url)}" placeholder="https://protocol-rest-push.…workers.dev" autocapitalize="off" autocorrect="off" spellcheck="false"></div>
      <div class="mc-line" style="margin-top:2px">Deploy it once from <span class="num">push-worker/</span> in the repo: <span class="num">./scripts/deploy.sh</span>. It prints this URL.</div>
    </div>
    <div class="row-btns">
      <button class="btn quiet" id="pa-off">Turn off</button>
      <button class="btn primary" id="pa-on">Save &amp; turn on</button>
    </div>`, {
    onOpen(sheet, close) {
      const state = $('#pa-state', sheet);
      pushStatus().then((s) => { state.textContent = s.txt; });
      $('#pa-on', sheet).addEventListener('click', async () => {
        const v = $('#pa-url', sheet).value.trim().replace(/\/$/, '');
        if (!/^https:\/\/\S+$/.test(v)) return toast('That needs to be an https:// URL', 'bad');
        const prevUrl = store.settings.pushUrl;
        store.saveSettings({ pushUrl: v });
        state.textContent = 'Subscribing…';
        try {
          await enablePush();
          toast('Rest alerts on — locked-phone bells from here on', 'ok', 3600);
          close();
        } catch (err) {
          // a URL that doesn't work is not saved — keeping it would leave
          // the console reading "Set up" while every future rest armed
          // nothing
          store.saveSettings({ pushUrl: prevUrl });
          $('#pa-url', sheet).value = v; // keep what they typed, for fixing
          state.textContent = err.message || 'Could not turn on';
          toast(err.message || 'Could not turn on', 'bad', 4000);
        }
      });
      $('#pa-off', sheet).addEventListener('click', async () => {
        await disablePush();
        store.saveSettings({ pushUrl: '' });
        toast('Rest alerts off — the in-app bell still rings', 'ok', 3000);
        close();
      });
    },
  });
}

// ——— overrides ———
// Both override paths rebuild tonight's draft behind the same dirty-draft
// confirm (a draft built under the old phase/day keeps the old weights),
// and both refund a clean unseen world draw to the universe pool first —
// without the refund a phase or day change quietly burned a draw and
// worlds repeated early. A dirty or reopened draft's world is never
// refunded (seen / already dealt).

function rebuildTonight() {
  const d = store.draft;
  const dirty = d?.exercises?.some((x) => x.sets.some((s) => s.done));
  if (d?.world && !dirty && !d.reopened) returnWorld(d.session_type, d.world);
  store.clearDraft();
}

export function phaseOverrideSheet(info) {
  optionSheet({
    title: 'Lock a phase by hand',
    sub: 'Phases normally advance by calendar',
    options: [
      { label: 'Automatic (by date)', selected: !store.settings.phaseOverride, value: null },
      ...store.livePlan().phases.map((p) => ({
        label: p.name,
        hint: `${fmtDate(p.start)} – ${fmtDate(p.end)}`,
        selected: store.settings.phaseOverride === p.id,
        value: p.id,
      })),
    ],
    onPick(opt) {
      if (opt.value === (store.settings.phaseOverride ?? null)) return;
      applyPhaseOverride(opt.value, opt.label);
    },
  });
}

// A lock rebases tonight rather than rebuilding it from empty: every set
// already logged stays as performed and only what is still owed takes the
// new phase. It used to drop the whole night behind a confirm.
function applyPhaseOverride(value, label = '') {
  store.saveSettings({ phaseOverride: value });
  rebaseDraft();
  // Say it where he is looking: a fresh review written for another kind of
  // phase stops setting the numbers the moment the lock lands.
  const today = todayStr();
  const info = engine.phaseForDate(store.livePlan(), today, value);
  const aside = engine.coachFresh(store.history, store.coach, today) && coachSetAside(store.livePlan(), store.coach, info);
  toast(value ? `Locked: ${label}${aside ? ' — trainer’s numbers set aside' : ''}` : 'Back to automatic');
}

// The manual day pin: where the six-day order resumes after a break. The
// athlete owns scheduling; the trainers own the numbers — picking a day
// never changes a weight, and the pin is consumed the moment a night banks
// (store.upsertEntry), so the order continues from what was actually done.
export function dayOverrideSheet() {
  const plan = store.livePlan();
  const auto = engine.rotationNext(plan, store.history); // what Automatic picks
  const lastByType = {};
  for (const e of engine.sortedHistory(store.history)) lastByType[e.session_type] = e.date;
  optionSheet({
    title: 'Set tonight’s workout',
    sub: 'The order continues from whatever you log',
    options: [
      { label: `Automatic — next is ${plan.sessions[auto]?.name ?? auto}`, selected: !store.settings.dayOverride, value: null },
      // Every day the program defines, rotation first: a day the trainer left
      // out of the rotation can still be pinned by hand.
      ...[...plan.rotation, ...Object.keys(plan.sessions).filter((t) => !plan.rotation.includes(t))].map((t) => ({
        label: plan.sessions[t]?.name ?? t,
        hint: t === auto ? 'Next up' : lastByType[t] ? `Last ${fmtDate(lastByType[t])}` : 'Never logged',
        selected: store.settings.dayOverride === t,
        value: t,
      })),
    ],
    onPick(opt) {
      if (opt.value === (store.settings.dayOverride ?? null)) return;
      applyDayOverride(opt.value, opt.value ? (plan.sessions[opt.value]?.name ?? opt.value) : '');
    },
  });
}

function applyDayOverride(value, label = '') {
  const apply = () => {
    rebuildTonight();
    store.saveSettings({ dayOverride: value });
    toast(value ? `Tonight: ${label}. Once it’s logged the order continues from there.` : 'Back to the automatic order');
  };
  const dirty = store.draft?.exercises.some((x) => x.sets.some((s) => s.done));
  if (dirty) {
    confirmSheet({
      title: 'Drop tonight’s logged sets?',
      body: 'Changing the workout rebuilds tonight from scratch.',
      confirmLabel: 'Change workout', danger: true,
      onConfirm: apply,
    });
  } else apply();
}

function exportData() {
  const blob = new Blob(
    [JSON.stringify({ kind: 'protocol-export', exported: new Date().toISOString(), plan: store.plan, history: store.history }, null, 2)],
    { type: 'application/json' }
  );
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `protocol-export-${todayStr()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000); // sync revoke aborts the download on some engines
}
