// THE CARD — a whole night's numbers on one screen, before you lift a thing.
// Same engine call the session screen makes (engine.previewSession wraps the
// very same prescribe), so what you read here is exactly what the console
// will prefill. No second guess, no drift.
import { esc, fmtWU, fmtWUnit, fmtDate, fmtSetLine, estimateMins, repWord, repShort } from '../util.js';
import { store } from '../store.js';
import * as engine from '../engine.js';
// ICONS lives in components.js — util.js has its own smaller set without
// pencil/warn, and importing from there rendered a literal "undefined".
import { openSheet, ICONS } from '../components.js';
import { universeOf } from '../worlds.js';

const repsWord = (x) => repWord(x.repUnit);
// The step a lift moves in, in the unit its machine reads — a kg stack is
// 2.5 kg, not "5.51 lb".
const stepName = (x) => (x.unit === 'kg' ? `the ${fmtWU(x.inc, 'kg')} kg step` : `the ${fmtWU(x.inc, 'lb')} lb step`);
// Every weight in a sentence is shown in the lift's own unit.
const W = (x, w) => fmtWU(w, x.unit ?? 'lb');
const WU = (x, w) => fmtWUnit(w, x.unit ?? 'lb');
// The `?.` has to reach `sessions` too — a cached plan without it (a partial
// or failed load) turned a cross-day card into a thrown render, not a fallback.
const dayName = (t) => store.livePlan()?.sessions?.[t]?.name ?? store.plan?.sessions?.[t]?.name ?? t;
// The heaviest weight the card is SHOWING. On a live session card that is the
// number he dialled in, not the engine's opening bid — quoting rxWeight put a
// weight in the sentence that appeared nowhere else on screen the moment he
// edited one. (In the preview nothing is edited, so the two are the same.)
const topRx = (x) => Math.max(0, ...x.sets.map((s) => s.weight ?? s.rxWeight ?? 0));

const joinList = (a) => (a.length <= 1 ? (a[0] ?? '') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const setList = (n) => (n.length === 1 ? `set ${n[0]}` : `sets ${joinList(n)}`);
// Last visit's sets, aligned to the prescribed ones: a trimmed night keeps its
// TAIL, so prescribed set 1 is last visit's set 2.
const alignPrev = (x) => {
  const prevSets = (x.last ?? x.prev)?.sets;
  if (!Array.isArray(prevSets) || !prevSets.length || !x.sets?.length) return null;
  const off = Math.max(0, prevSets.length - x.sets.length);
  return { prevSets, at: (i) => prevSets[i + off] ?? null };
};

// Any set where the card asks for FEWER reps than he already did, because he
// went past the top of the range. The number shrinking on screen is the thing
// he sees; the reason is not, unless it is written down.
function beatTheRange(x) {
  const a = alignPrev(x);
  if (!a || x.repUnit) return '';
  const over = [];
  for (let i = 0; i < x.sets.length; i++) {
    const was = a.at(i);
    if (was && (was.reps ?? 0) > (x.sets[i]?.reps ?? 0) && (was.reps ?? 0) > x.repMax) {
      over.push({ n: i + 1, reps: was.reps });
    }
  }
  if (!over.length) return '';
  const which = joinList(over.map((o) => `set ${o.n} (<span class="num">${o.reps}</span>)`));
  return ` You were already past the top of the range on ${which} — it's the other sets holding the raise back.`;
}

// What the prescription did to last visit's WEIGHTS, in the athlete's words.
// Since 7 Dec the card asks ONE working weight on every set (the heaviest
// weight he moved inside the range last visit), so the only things to explain
// are a staircase or a drop flattened to that weight, and the set count.
function repeatDeltas(x) {
  const a = alignPrev(x);
  if (!a) return [];
  const { prevSets } = a;
  const out = [];
  const w = x.sets[0]?.weight ?? 0;
  if (prevSets.some((q) => (q.weight ?? 0) !== w)) {
    // Say only what is true of THIS weight (engine.workingWeight's three cases).
    const atW = prevSets.filter((q) => q.weight === w && (q.reps ?? 0) >= x.repMin).length;
    const heavierInRange = prevSets.some((q) => (q.weight ?? 0) > w && (q.reps ?? 0) >= x.repMin);
    const why = atW >= 2
      ? (heavierInRange ? 'the heaviest you held for two or more sets inside the range (a heavier single set is not yet your working weight)' : 'the heaviest you held for two or more sets inside the range')
      : atW === 1 ? 'your heaviest set inside the range'
        : 'your heaviest set (none reached the bottom of the range)';
    out.push(`one working weight on every set, <span class="num">${W(x, w)}</span>, ${why}`);
  }
  if (x.sets.length > prevSets.length) {
    out.push(`padded back to the planned ${x.sets.length} sets (you logged ${prevSets.length})`);
  }
  if (x.sets.length < prevSets.length) {
    out.push(`cut to the planned ${x.sets.length} sets from the ${prevSets.length} you logged`);
  }
  return out;
}

// WHY this number — one plain-English sentence per prescription. Lives here
// (not in session.js) so the preview and the exercise card always tell the
// same story; session.js imports this map.
// When tonight's set count differs from the last visit's, the sentence says
// so (the strip right above it shows the old count).
function setCountNote(x, tail = '', whose = 'the planned') {
  const n = (x.last ?? x.prev)?.sets?.length ?? 0;
  if (!n || n === x.sets.length || x.bodyweight) return '';
  return ` ${x.sets.length > n ? `Padded to ${whose} ${x.sets.length} sets (you logged ${n})` : `Cut to ${whose} ${x.sets.length} sets from the ${n} you logged${tail}`}.`;
}

export const BASIS = {
  // JUST THE REASON. "Set by your trainer in the Jul 22 morning review:" was
  // eight words of identical boilerplate on every single card — a third of
  // the text on screen, saying the same thing seven times. WHO and WHEN are
  // stated ONCE, in the receipt at the top.
  coach: (x) => `${x.coachRx?.reason ? `“${esc(x.coachRx.reason)}”` : 'Set by your trainer.'}${setCountNote(x, '', 'your trainer’s')}`,
  // A raise over a night with a different set count named the weight and
  // left the count to be noticed: on 7 Dec he did 4 sets of low leg press,
  // the card for next time showed 3 under "Up 220 → 230".
  progress: (x) => (x.bump > 0
    ? `<span class="up">Up <span class="num">${W(x, x.prevTop)}</span> → <span class="num">${W(x, x.prevTop + x.bump)}</span> ${x.unit === 'kg' ? 'kg' : 'lb'}</span> — you hit the top of the ${x.repUnit ? `${repWord(x.repUnit).replace(/s$/, '')} range` : 'rep range'} on every set${x.srcDate ? ` on ${fmtDate(x.srcDate)}` : ' last time'}.`
    : `<span class="up">Holding</span> at <span class="num">${WU(x, x.prevTop)}</span>. Keep owning the ${repsWord(x)}.`) + setCountNote(x),
  // "Repeating" must only be said when it is TRUE. The engine reorders sets
  // into performed order, never steps backwards mid-session, and pads a
  // short night up to the planned set count — so the
  // prescription frequently is NOT a copy. Saying so anyway put a sentence on
  // screen that the numbers right above it contradicted (14 of 34 repeat rows
  // in the live data). The claim is now scoped to the WEIGHTS, which is the
  // only part that carries over: the reps are tonight's ask (repMax), and the
  // tail states it as an instruction rather than leaving it to be read off a
  // strip that used to say something else.
  repeat: (x) => {
    const changes = repeatDeltas(x);
    const src = x.srcDate ? ` (${fmtDate(x.srcDate)})` : '';
    // Tonight's ask is one rep over his weakest working set (or the same reps
    // when he did the weight only once), never a jump to the top of the
    // range. The sentence says tonight's number AND what earns the raise.
    const ask = Math.min(...x.sets.map((q) => q.reps ?? x.repMax));
    const tail = ask >= x.repMax
      ? ` Hit ${x.repMax} ${repsWord(x)} on every set tonight and the app raises this lift next time.`
      : ` Tonight: ${ask} ${repsWord(x)} on every set. Reach ${x.repMax} on every set and the app raises this lift next time.`;
    // "Same weights as Jul 23, set 2 brought up" contradicts itself inside
    // one sentence — the moment anything moved, the lead has to be "built
    // from", not "same as".
    const lead = changes.length
      ? `Built from this day’s last visit${src}, ${joinList(changes)}.`
      : `Same weights as this day’s last visit${src}.`;
    return `${lead}${tail}${beatTheRange(x)}`;
  },
  // States the weight the card ACTUALLY prefills (topRx), not the raw
  // cross-day number — quoting a number that appears nowhere on the card is
  // the failure this file exists to prevent.
  // The set COUNT moves here too — a 2-set night against a 4-set slot showed
  // four rows under a sentence that only ever explained the weight. `repeat`
  // has said this since v71; silence on the same fact here was the last card
  // that could still change a number without naming the change.
  cross: (x) => {
    const count = setCountNote(x, ', keeping the heaviest');
    return x.cross
      ? `Raised to <span class="num">${WU(x, topRx(x))}</span> to match what you already did on ${esc(dayName(x.cross.sessionType))} (${fmtDate(x.cross.date)}: <span class="num">${W(x, x.cross.weight)}×${x.cross.reps}${repShort(x.repUnit)}</span>). Progress counts wherever it happens.${count}`
      : `Raised to match your latest work on another day.${count}`;
  },
  hold: (x) => `Prep block — the weight holds at <span class="num">${WU(x, x.prevTop)}</span> on purpose; matching last time’s ${repsWord(x)} is the win.`,
  // x.prev on a session card, x.last in the preview — either means "there is
  // older work on record for this lift, just not on this day yet".
  seed: (x) => (x.prev || x.last) ? `Program starting weight — this day hasn’t logged this lift yet (your older log is shown for reference).` : `Program starting weight — first time logging this lift.`,
  calibration: (x) => !x.prevTop ? `Calibration week — seed weight minus 10%.`
    : x.pct != null
      ? `<span class="num">${WU(x, topRx(x))}</span> = ${x.pct}% of seed <span class="num">${W(x, x.prevTop)}</span> — target 90%, rounded down to ${stepName(x)}.`
      : `Target 90% of seed <span class="num">${W(x, x.prevTop)}</span>, rounded down to ${stepName(x)}.`,
  deload: (x) => !x.prevTop ? `Deload week — lighter on purpose.`
    : x.pct != null
      ? `<span class="num">${WU(x, topRx(x))}</span> = ${x.pct}% of <span class="num">${W(x, x.prevTop)}</span> — target 80%, rounded down to ${stepName(x)}.`
      : `Target 80% of <span class="num">${W(x, x.prevTop)}</span>, rounded down to ${stepName(x)}.`,
  verify: (x) => esc(x.note || 'Verify weight'),
  // A fixed 60-second plank is not "beat last time's reps", and its unit is
  // seconds. Match the slot's actual range and unit like every other basis.
  bodyweight: (x) => {
    const unit = repsWord(x);
    const target = x.sets?.[0]?.reps ?? x.repMin;
    if (x.repMin === x.repMax) return `Bodyweight — hold <span class="num">${x.repMax}</span> ${unit}, every set.`;
    // "Beat it" is only an instruction while there is room above. At the top of
    // the range there isn't: the chip overhead reads 10–12, so telling him to
    // beat 12 asks for a number his own plan doesn't contain.
    return target >= x.repMax
      ? `Bodyweight — you held <span class="num">${target}</span> ${unit} last time, the top of the range; hold it on every set tonight.`
      : `Bodyweight — you held <span class="num">${target}</span> ${unit} last time; beat it.`;
  },
};

// Short chip per row, so the whole night's shape reads at a glance without
// opening anything: what changed, and who changed it.
const TAG = {
  coach: { txt: 'trainer', cls: 'coach' },
  progress: { txt: 'going up', cls: 'up' },
  cross: { txt: 'carried over', cls: 'up' },
  repeat: { txt: 'same as last', cls: '' },
  hold: { txt: 'holding', cls: '' },
  seed: { txt: 'starting weight', cls: '' },
  calibration: { txt: 'calibration', cls: '' },
  deload: { txt: 'deload', cls: '' },
  verify: { txt: 'verify', cls: 'warn' },
  bodyweight: { txt: 'bodyweight', cls: '' },
};

// THE RECEIPT. Who set tonight's numbers — counted from the prescriptions the
// app actually produced, not from anything the packet claims about itself.
// A lift is "trainer" only if its basis came out of the coach branch; every
// other lift was arithmetic, and this says so by name.
export function provenance(rows, coach = store.coach, fresh = false, setAside = null) {
  const byTrainer = rows.filter((r) => r.basis === 'coach');
  const byRules = rows.filter((r) => r.basis !== 'coach');
  const producer = coach?.produced_by ?? null;
  return {
    total: rows.length,
    trainer: byTrainer.map((r) => r.name),
    rules: byRules.map((r) => ({ name: r.name, basis: r.basis })),
    fresh,
    setAside: fresh ? setAside : null,
    date: coach?.date ?? null,
    reviewedThrough: coach?.reviewed_through ?? null,
    // 'scheduled-task' = the autonomous daily run. Anything else was a human
    // or a Claude session writing the packet by hand, and must say so.
    automatic: producer === 'scheduled-task',
    producer,
    reviewer: coach?.reviewer ?? null,
  };
}

// A fresh review written for a different KIND of phase than the one locked by
// hand: engine.prescribe sets its loads aside, and every receipt has to say
// why, or "no trainer review is driving tonight" reads as a broken sync.
export function coachSetAside(plan, coach, phaseInfo) {
  if (!coach || !phaseInfo?.override || engine.coachPhaseMatches(plan, coach, phaseInfo)) return null;
  return { written: engine.coachPhaseFor(plan, coach), locked: phaseInfo.phase };
}

export function setAsideText(s, date) {
  // Since 7 Dec only a lock to a deload sets a review aside: it is the one
  // lock that says "give me a lighter week".
  return `The review of ${esc(fmtDate(date))} was written for ${esc(s.written.name)} and you locked ${esc(s.locked.name)} by hand, so tonight is the lighter week you asked for and every lift comes from the deload rules. Set the phase back to Automatic to use the review.`;
}

// One honest paragraph, built from the receipt above.
export function provenanceText(p) {
  if (p.setAside) return `<b>The trainer’s numbers are set aside tonight.</b> ${setAsideText(p.setAside, p.date)}`;
  if (!p.trainer.length && !p.fresh) {
    return p.date
      ? `<b>No trainer review is driving tonight.</b> The last one (${esc(fmtDate(p.date))}) is stale or was written for another session, so all ${p.total} lifts come from the standing rules — the app's own arithmetic on your log.`
      : `<b>No trainer review has ever been applied.</b> All ${p.total} lifts come from the standing rules — the app's own arithmetic on your log.`;
  }
  const src = p.automatic
    ? `the automatic daily review of ${esc(fmtDate(p.date))}`
    : `a review written by hand on ${esc(fmtDate(p.date))} <b>(not the automatic daily run)</b>`;
  return `<b>${p.trainer.length} of ${p.total} lifts</b> were set by ${src}, which read your log through ${esc(fmtDate(p.reviewedThrough))}. The other ${p.rules.length} came from the standing rules. Each lift says which on its own card.`;
}

// What the trainer owes him beyond tonight's numbers, rendered under the
// brief: an answer to every note he wrote on a card (keyed in the packet's
// answers[], gated by validate-coach), and the show-prep plan once the show is
// inside the prep window. Before 2026-11-17 neither had anywhere to appear:
// his questions were answered, when they were, somewhere inside a long brief.
export function coachExtras(coach) {
  const answers = (coach?.answers ?? []).filter((a) => a?.note && a?.answer);
  const prep = coach?.review?.prep;
  const open = answers.filter((a) => a.status === 'open').length;
  let html = '';
  if (answers.length) {
    html += `<div class="card pv-brief pv-answers"><details class="why"><summary>Your notes, answered (${answers.length}${open ? `, ${open} still open` : ''})</summary>
      ${answers.map((a) => `<div class="pv-qa"><div class="pv-q">“${esc(a.note)}”<span class="pv-qd">${esc(fmtDate(a.date))}${a.status === 'open' ? ' · still open' : ''}</span></div>
        <div class="pv-brief-b">${esc(a.answer)}</div></div>`).join('')}
    </details></div>`;
  }
  if (prep?.plan) {
    html += `<div class="card pv-brief pv-prep"><details class="why"><summary>Show prep · ${esc(String(prep.weeks_out ?? '?'))} weeks out</summary>
      <div class="pv-brief-b">${esc(prep.plan)}</div>
      ${prep.next_step ? `<div class="pv-brief-b"><b>Next:</b> ${esc(prep.next_step)}</div>` : ''}
      ${(prep.data_missing ?? []).length ? `<div class="pv-why">Still missing: ${esc(prep.data_missing.join('; '))}</div>` : ''}
    </details></div>`;
  }
  return html;
}

export function previewRows(sessionType, dateStr = null) {
  const date = dateStr ?? new Date().toLocaleDateString('sv-SE');
  const plan = store.livePlan();
  const phaseInfo = engine.phaseForDate(plan, date, store.settings.phaseOverride);
  return { rows: engine.previewSession(plan, store.history, sessionType, phaseInfo, store.coach), phaseInfo };
}

// The preview sheet. `when` is a human label ("Tonight", "Tomorrow", …).
export function previewSheet(sessionType, { when = null, dateStr = null } = {}) {
  const plan = store.livePlan();
  if (!plan?.sessions[sessionType]) return;
  const { rows, phaseInfo } = previewRows(sessionType, dateStr);
  const U = universeOf(sessionType);
  const totalSets = rows.reduce((n, r) => n + r.sets.length, 0);
  const mins = estimateMins(rows);
  // The brief and its flags describe ONE session — the one the trainer wrote
  // them for. Rendering them on all six put "Legs B tonight, calves at 280"
  // at the top of the Push A card.
  const packetSession = store.coach?.session_expected ?? null;
  const coachFresh = engine.coachFresh(store.history, store.coach, phaseInfo.date)
    && (!packetSession || packetSession === sessionType);
  const flags = coachFresh ? (store.coach?.flags ?? []) : [];
  // Count rows whose LOAD actually differs from last time — the basis label is
  // not the question the footer answers. A 'coach' row that holds the exact
  // same sets did not change; a 'repeat' row padded to 4 sets did. Reps are
  // deliberately excluded: every held lift now asks for the top of its range,
  // so counting rep asks would flag all eight lifts every night and the line
  // would mean nothing. Bodyweight lifts have no load, so their rep ask IS
  // their number.
  const changed = rows.filter((r) => {
    const prev = r.last?.sets;
    if (!prev?.length) return false;
    const key = (s) => (r.bodyweight ? (s.reps ?? 0) : (s.weight ?? 0));
    return r.sets.length !== prev.length || r.sets.some((s, i) => key(s) !== key(prev[i]));
  }).length;
  const prov = provenance(rows, store.coach, coachFresh, coachSetAside(plan, store.coach, phaseInfo));

  openSheet(`
    <h2>${esc(plan.sessions[sessionType].name)}${when ? ` — ${esc(when.toLowerCase())}` : ''}</h2>
    <div class="sub">${esc(U?.name ?? '')} · ${rows.length} acts · ${totalSets} sets · ≈${mins} min${phaseInfo.phase ? ` · ${esc(phaseInfo.phase.name)}` : ''}</div>
    ${coachFresh && store.coach?.brief ? `
      <div class="card pv-brief">
        <details class="why"><summary>Trainer’s note, ${esc(fmtDate(store.coach.date ?? store.coach.reviewed_through))}</summary>
        <div class="pv-brief-b">${esc(store.coach.brief)}</div></details>
      </div>` : ''}
    ${coachFresh ? coachExtras(store.coach) : ''}
    ${flags.map((f) => `<div class="pv-flag">${ICONS.warn} ${esc(f.note ?? f.kind ?? '')}</div>`).join('')}
    <div class="pv-list">
      ${(() => {
        // If every row would carry the same chip, the column is wallpaper —
        // drop it and let the receipt say it once.
        const bases = new Set(rows.filter((r) => r.basis !== 'bodyweight').map((r) => r.basis));
        const uniform = bases.size <= 1;
        return rows.map((r, i) => {
        const tag = uniform ? null : (TAG[r.basis] ?? { txt: r.basis, cls: '' });
        const ss = r.superset ? `<span class="pv-ss">superset</span>` : '';
        return `
        <div class="pv-row" data-ex="${esc(r.id)}" role="button" tabindex="0">
          <div class="pv-head">
            <span class="pv-n">${i + 1}</span>
            <span class="pv-name">${esc(r.as || r.name)}</span>${r.as ? `<span class="pv-as">for ${esc(r.name)}</span>` : ''}
            ${r.stalled ? '<span class="chipper warn">stalled</span>' : ''}
            ${ss}
            ${tag ? `<span class="pv-tag ${tag.cls}">${esc(tag.txt)}</span>` : ''}
          </div>
          <div class="pv-sets num">${esc(fmtSetLine(r.sets, { repUnit: r.repUnit, bodyweight: r.bodyweight, unit: r.unit }))}${r.unit === 'kg' ? ' <span class="pv-unit">kg</span>' : ''}</div>
          ${r.cue ? `<div class="pv-why"><b>Trainer:</b> ${esc(r.cue)}</div>` : ''}
          ${r.sets.some((q) => q.note) ? `<div class="pv-why">${r.sets.map((q, i) => q.note ? `Set ${i + 1}: ${esc(q.note)}` : '').filter(Boolean).join(' · ')}</div>` : ''}
          <div class="pv-why">${BASIS[r.basis]?.(r) ?? ''}</div>
          ${r.last ? `<div class="pv-last">${esc(dayName(r.last.session))} · ${fmtDate(r.last.date)}${r.last.deload ? ' · deload' : ''}${r.last.gym ? ` · @ ${esc(r.last.gym)}` : ''} — <span class="num">${esc(fmtSetLine(r.last.sets, { repUnit: r.repUnit, bodyweight: r.bodyweight, unit: r.unit }))}</span></div>` : ''}
          ${r.other ? `<div class="pv-last">${esc(dayName(r.other.session))} · ${fmtDate(r.other.date)}${r.other.deload ? ' · deload' : ''}${r.other.gym ? ` · @ ${esc(r.other.gym)}` : ''} — <span class="num">${esc(fmtSetLine(r.other.sets, { repUnit: r.repUnit, bodyweight: r.bodyweight, unit: r.unit }))}</span></div>` : ''}
          ${(r.last?.note || r.other?.note) ? `<div class="pv-note">“${esc(r.last?.note || r.other?.note)}”</div>` : ''}
        </div>`;
        }).join('');
      })()}
    </div>
    <div class="card pv-prov">
      <div class="pv-prov-h">Who set these numbers</div>
      <div class="pv-prov-b">${provenanceText(prov)}</div>
      ${prov.rules.length ? `<div class="pv-prov-l">Standing rules tonight: ${esc(prov.rules.map((r) => r.name).join(', '))}.</div>` : ''}
      <div class="pv-prov-l">Every review is a file in your repo — <span class="num">data/coach/</span> — with a commit you can read.</div>
    </div>
    <div class="pv-foot">${changed ? `${changed} lift${changed === 1 ? '' : 's'} changed since last time. ` : 'Nothing changed since last time. '}Tap any lift for its form guide. Nothing here is locked — what you log is what counts.</div>`, {
    onOpen(sheet, close) {
      sheet.addEventListener('click', async (e) => {
        const row = e.target.closest('.pv-row');
        if (!row) return;
        close();
        const { howtoSheet } = await import('./session.js');
        setTimeout(() => howtoSheet(row.dataset.ex), 120);
      });
    },
  });
}
