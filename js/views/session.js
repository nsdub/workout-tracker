// LIFT — one objective at a time inside its world. Giant numbers, one giant
// world-verb button, trophies for banked sets. Backend logic untouched.
import { $, esc, fmtW, fmtWU, fmtWUnit, todayStr, fmtDate, haptic, sessionMins, fmtSetLine, restWorkStats, mmss, repShort, repLabel, repWord } from '../util.js';
import { store } from '../store.js';
import { lastBodyweight } from '../body.js';
import * as engine from '../engine.js';
import { flushQueue, checkConnection, pullRemote, importSeedBundle } from '../github.js';
import { numpadSheet, optionSheet, confirmSheet, openSheet, toast, showRestTimer, hideRestTimer, restBellAt, burstAt, flashCard, prOverlay, ICONS } from '../components.js';
import { applyWorld, universeOf, worldDef, pickWorld, returnWorld, NEUTRAL_COPY } from '../worlds.js';
import { sfx } from '../audio.js';
import { BASIS, previewSheet, provenance, provenanceText, coachSetAside, setAsideText, coachExtras } from './preview.js';
import { changeLine, openProgramSheet } from '../program.js';

// A "night" is a LIFTING night. store.history also holds conditioning entries
// (supplemental: true, written by the cardio logger), and counting those
// inflated every night number on screen. Delegates to the engine's own fence
// so there is one definition, not a second one drifting beside it.
const liftNights = (h = store.history) => engine.sortedHistory(h);

// Per-lift facts that live in the GYM PROFILE, not the draft: the unit a
// machine reads in and what he actually does in the slot here. Read live, so
// switching gyms mid-session flips the card without rebuilding the night.
const unitOf = (id) => (store.plan ? engine.unitFor(store.livePlan(), id) : 'lb');
// A STANDING swap lives in the gym profile and stays until he ends it; a
// ONE-NIGHT swap lives on tonight's draft only (`asTonight`). Before 7 Dec
// every "did instead" was standing, so a machine taken on 28 Nov renamed his
// Pull A row and curl for good and the 6 Dec card showed the substitutes'
// names over the program lifts' numbers ("WHY THE FUCK WOULD YOU MAKE THIS A
// PERMANENT CHANGE", "Stupid app design"). Tonight's choice wins; an empty
// string tonight means "the program's lift tonight" over a standing swap.
const standingAs = (id) => store.livePlan()?.exercises?.[id]?.as ?? null;
const tonightEx = (id) => store.draft?.exercises?.find((e) => e.id === id) ?? null;
const asOf = (id) => {
  const t = tonightEx(id);
  // typing the lift's own name is "the program's lift", not a substitute
  if (t && typeof t.asTonight === 'string') return t.asTonight.trim() && !engine.sameLiftName(t.asTonight, t.name) ? t.asTonight.trim() : null;
  return standingAs(id);
};
const gymName = () => (store.settings.gym || '').trim();
// A set line in the unit the card is showing ("45×8  45×8  50×5").
// `ru` is what the rep numbers count when not reps (sec, min, m, yd).
const setsLine = (sets, unit, ru = null) => (sets ?? []).map((s) => `${fmtWU(s.weight, unit)}×${Number(s.reps) || 0}${repShort(ru)}`).join('  ');
// Set numbers as "2", "2–4" or "2, 4". A range is written ONLY when the
// numbers are consecutive: "sets 2–4" over a 2-and-4 change names set 3 as
// moved when it did not, and every number this app says out loud has to be
// one he can check against the strip.
export const setNums = (nums) => (nums.every((n, i) => i === 0 || n === nums[i - 1] + 1) && nums.length > 1
  ? `${nums[0]}–${nums[nums.length - 1]}`
  : nums.join(', '));

// A note he wrote on this lift last time. The card used to quote it back to
// him, which he has no use for — he writes notes FOR the trainers, to change
// the program or as a record. So the card reports what happened to it instead
// of reciting it. The packet states the latest logged date its dossier
// covered, so a note on or before that date was in the file the panel read;
// that, and only that, is claimed as reviewed. With no such date the line
// claims nothing about a review — the note is in the record either way,
// because the dossier is built from the same history files the app writes.
export function noteReceipt(date) {
  const pkt = store.coach;
  const through = pkt?.reviewed_through ?? null;
  if (through && date && date <= through) {
    return `Your ${fmtDate(date)} note was in the review your trainers ran${pkt.date ? ` ${fmtDate(pkt.date)}` : ''}`;
  }
  if (through) return `Your ${fmtDate(date)} note is in the record — no review has read it yet`;
  return `Your ${fmtDate(date)} note is saved with that session`;
}

let root = null;
let focusIdx = null;
let lastLogAt = 0;
let freshEdit = null;      // { field, at } — numpad confirm replays val-pop on the card
let resumeAsked = false;
let announceWorld = false; // set when a fresh draft lands in a new world
let navDir = null;         // 'next' | 'prev' — card slide direction
let lastWorldKey = null;   // entrance animations only when this changes

export function render(el) {
  root = el;
  if (!store.plan) { applyWorld('sb'); return renderSetup(); }
  const today = todayStr();
  const phaseInfo = engine.phaseForDate(store.livePlan(), today, store.settings.phaseOverride);
  ensureDraft(today, phaseInfo);
  // Tonight is already in the books and nothing is in progress: the night is
  // BANKED. No auto-built tomorrow-dated-today draft, no burned world draw.
  if (!store.draft) return renderBanked(today, phaseInfo);
  if (!store.draft.world) { // drafts from before the universes knew about worlds
    store.draft.world = pickWorld(store.draft.session_type);
    store.saveDraft(store.draft);
  }
  applyWorld(store.draft.session_type, store.draft.world);
  // Don't burn the world reveal under the results overlay: a quiet re-render
  // mid-ceremony (sync emit) leaves the flag set for the take-a-bow re-render.
  if (announceWorld && !document.querySelector('.results')) {
    announceWorld = false;
    const U = universeOf(store.draft.session_type);
    const W = worldDef(store.draft.session_type, store.draft.world);
    if (U && W) setTimeout(() => {
      // Only flash if Tonight is still the tab on stage — a cross-tab reveal
      // over the Atlas is noise, not ceremony.
      if (root?.classList.contains('active')) flashCard(`TONIGHT: ${W.name}`, U.name, () => {});
    }, 350);
  }
  if (store.draft.date !== today && !resumeAsked && !store.draft.reopened) {
    resumeAsked = true;
    setTimeout(() => confirmSheet({
      title: `Finish ${fmtDate(store.draft.date)}, or start fresh?`,
      body: 'You have logged sets from a previous day. "Never mind" keeps finishing that night.',
      confirmLabel: 'Start tonight fresh',
      danger: true,
      onConfirm() { hideRestTimer(); store.clearDraft(); focusIdx = null; render(root); renderDock(); },
    }), 300);
  }
  const n = store.draft.exercises.length;
  if (focusIdx == null || focusIdx >= n) focusIdx = defaultFocus(store.draft);
  // a re-render inside the same world must not replay the entrance — the
  // stage stays still and only the card moves
  const worldKey = `${store.draft.session_type}:${store.draft.world}`;
  root.classList.toggle('no-entrance', worldKey === lastWorldKey);
  lastWorldKey = worldKey;
  renderWorldScreen(store.draft, phaseInfo);
  navDir = null;
  renderDock();
}

function defaultFocus(d) {
  const i = d.exercises.findIndex((x) => x.sets.some((s) => !s.done && !s.skipped));
  return i === -1 ? Math.max(0, d.exercises.length - 1) : i;
}

// consecutive training days ending yesterday (tonight isn't banked yet).
// todayStr formats in LOCAL time — toISOString would walk UTC dates and
// miscount the streak for any evening lifter west of Greenwich.
//
// LIFTING nights only. The plan puts cardio "after lifting or on the rest
// day", so a cardio-only day is a day he RESTED from lifting — counting it
// would chain a streak through the rest day and then tell him to take the
// rest day he had just taken. (Latent today: his one logged cardio session
// shares a date with a lift, so the date set is unchanged either way.)
function trainStreak(history, today) {
  const days = new Set(engine.sortedHistory(history).map((e) => e.date));
  const d = new Date(today + 'T12:00:00');
  let n = 0;
  d.setDate(d.getDate() - 1);
  while (days.has(todayStr(d))) { n++; d.setDate(d.getDate() - 1); }
  return n;
}

// ——— First run ———

function renderSetup() {
  root.onclick = null;
  // The first screen is a mission poster, not blank paper: Cinzel wordmark,
  // gold underline, two star-with-face crew members from the cosmos.
  const starface = (size) => `<svg width="${size}" height="${size}" viewBox="0 0 30 30" aria-hidden="true"><path d="M15 1 L18.7 10.4 L28.5 11 L20.9 17.4 L23.4 27 L15 21.6 L6.6 27 L9.1 17.4 L1.5 11 L11.3 10.4 Z" fill="#ffd24a" stroke="#c2822c" stroke-width="1.4"/><circle cx="12" cy="13.4" r="1.5" fill="#2a1a08"/><circle cx="18" cy="13.4" r="1.5" fill="#2a1a08"/><path d="M12.6 17 q2.4 1.8 4.8 0" stroke="#2a1a08" stroke-width="1.2" fill="none"/></svg>`;
  root.innerHTML = `
    <div class="empty"><div class="card-e">
      <div class="su-stars">${starface(30)}${starface(22)}</div>
      <div class="su-poster">PROTOCOL</div>
      <p>Your training data lives in the workout-tracker repo on GitHub. Connect once and the show starts.</p>
      <div style="display:flex;flex-direction:column;gap:9px;margin-top:14px">
        <button class="btn primary" id="su-connect">Connect GitHub</button>
        <button class="btn quiet" id="su-import">Import seed bundle</button>
        <input type="file" id="su-file" accept=".json" hidden>
      </div>
    </div></div>`;
  $('#su-connect', root).addEventListener('click', connectSheet);
  $('#su-import', root).addEventListener('click', () => $('#su-file', root).click());
  $('#su-file', root).addEventListener('change', handleSeedFile);
}

export function connectSheet() {
  const s = store.settings;
  openSheet(`
    <h2>Connect GitHub</h2>
    <div class="sub">Fine-grained token, contents read-write</div>
    <div class="card">
      <div class="field"><label>Repository</label><input id="c-repo" value="${esc(s.owner)}/${esc(s.repo)}" autocapitalize="off"></div>
      <div class="field"><label>Token</label><input id="c-token" type="password" value="${esc(s.token)}" placeholder="github_pat_…" autocapitalize="off"></div>
    </div>
    <button class="btn primary" id="c-save">Connect &amp; pull</button>`, {
    onOpen(sheet, close) {
      $('#c-save', sheet).addEventListener('click', async () => {
        const [owner, repo] = $('#c-repo', sheet).value.trim().split('/');
        const token = $('#c-token', sheet).value.trim();
        if (!owner || !repo || !token) return toast('Fill in repo and token', 'bad');
        const prior = { owner: store.settings.owner, repo: store.settings.repo, token: store.settings.token };
        store.saveSettings({ owner, repo, token });
        const btn = $('#c-save', sheet);
        btn.textContent = 'Connecting…'; btn.disabled = true;
        try {
          await checkConnection();
          close();
          toast('Connected');
          await pullRemote();
          // A fresh token means the user just FIXED something — flush now,
          // ignoring any backoff window earned by the dead token.
          try { await flushQueue({ force: true }); } catch { await flushQueue(); }
          toast(store.plan ? 'Plan loaded' : 'Repo has no plan yet — import the seed bundle', store.plan ? 'ok' : 'bad', 3200);
        } catch (err) {
          store.saveSettings(prior); // never keep a token GitHub rejected
          btn.textContent = 'Connect & pull'; btn.disabled = false;
          toast('GitHub rejected it — check the token and repo name', 'bad', 4000);
        }
      });
    },
  });
}

export async function handleSeedFile(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const bundle = JSON.parse(await file.text());
    const n = importSeedBundle(bundle);
    toast(`Imported ${n} sessions`);
    flushQueue();
  } catch (err) {
    toast(err.message || 'Import failed', 'bad', 4000);
  }
  e.target.value = '';
}

// ——— Draft ———

function ensureDraft(today, phaseInfo) {
  const d = store.draft;
  const dirty = d?.exercises?.some((x) => x.sets.some((s) => s.done));
  // A reopened night (d.reopened) is an editing session over a BANKED entry:
  // it survives regardless of date or cleanliness — un-logging every set is a
  // legitimate mid-edit state, not abandonment — and it must never refund its
  // world, which came from the entry (already trained), not a fresh draw.
  if (d && (d.date === today || dirty || d.reopened)) {
    // Migration: pre-fix builds auto-drafted the NEXT session dated today the
    // moment tonight was banked. Such a draft — clean, not deliberately
    // started, sitting on top of a banked night — is reclaimed: refund its
    // unseen world and show the banked hero instead. Deliberate double-day
    // drafts carry d.deliberate; reopened drafts carry d.reopened — neither
    // is ever reclaimed.
    if (!dirty && !d.deliberate && !d.reopened && store.history.some((e) => e.date === today && !e.supplemental)) {
      if (d.world) returnWorld(d.session_type, d.world);
      store.clearDraft();
      return null;
    }
    // A fresher trainer review usually lands via sync moments AFTER tonight's
    // draft was built on app open. An untouched draft (no sets logged or
    // skipped, nothing added, no notes) rebuilds its prescriptions under the
    // new review — same world, same start time, nothing burned. The moment
    // the user has touched anything, their night is theirs: no rebuild.
    // An EDIT is a touch. Dialing 195 into the numpad and then having a
    // fresher packet land would silently restore the trainer's 175 with no
    // message and no undo — the user's own number, gone. The `!= null` guards
    // keep drafts written by older builds (rxWeight but no rxReps) working.
    const touched = dirty
      || d.exercises?.some((x) => x.adhoc || x.logNote || typeof x.asTonight === 'string' || x.sets.some((s) => s.skipped
        || (s.rxWeight != null && s.weight !== s.rxWeight)
        || (s.rxReps != null && s.reps !== s.rxReps)));
    // Never rebuild underneath an open sheet either: the numpad's confirm
    // closure points at the draft being replaced, so the pending edit would
    // be written to an orphan and vanish.
    const sheetOpen = !!document.querySelector('.sheet');
    // The night carries the phase it was built under (d.phase), and that id
    // rides into the banked entry. On 2026-10-29 Meso 3 was restarted on the
    // calendar mid-session: the night had been built as a deload, nothing
    // rebuilt it, so the cards kept deload numbers and the entry would have
    // banked as a deload night, which progression skips. When the phase for
    // the night's date has moved (a calendar edit synced, a lock), the night
    // is rebased: logged sets stay as performed, the rest take the new phase.
    // The same goes for the trainer's numbers. A night built while the review
    // still applied (v88 had no phase test, so a lock printed deload loads)
    // kept them after the phase test landed, because its phase id never moved.
    const dateInfo = engine.phaseForDate(store.livePlan(), d.date, store.settings.phaseOverride);
    const datePhase = dateInfo.phase?.id ?? null;
    if (!sheetOpen && !d.reopened
      && ((d.phase ?? null) !== datePhase || (d.coachApplied ?? null) !== coachApplies(d.date, dateInfo))) {
      rebaseDraft();
      return store.draft?.session_type ?? d.session_type;
    }
    // A NEW PROGRAM VERSION landing on a night he has already touched is
    // rebased, not rebuilt: every set he logged stays, the slots the trainer
    // changed take the new shape (rebaseDraft keeps performed work on a
    // dropped lift too). The stamp below covers the untouched case.
    if (d.date === today && touched && !sheetOpen && !d.reopened && (d.programVersion ?? 0) !== (store.program?.version ?? 0)) {
      rebaseDraft();
      return store.draft?.session_type ?? d.session_type;
    }
    // A fresh review may STEER the night (a skipped day, see
    // engine.nextSession). An untouched, non-deliberate draft of another
    // session follows it whenever they differ — not only when the review
    // stamp moves, because the draft may already carry the new stamp from a
    // rebuild that kept its old session type. That world goes back in the
    // pool and the steered session draws its own, announced like any first
    // open. A night he chose himself (deliberate) is never redirected.
    const steered = engine.nextSession(store.livePlan(), store.history, { override: store.settings.dayOverride, coach: store.coach, today });
    if (d.date === today && !touched && !sheetOpen && !d.reopened && !d.deliberate
      && steered !== d.session_type && store.livePlan().sessions[steered]) {
      if (d.world) returnWorld(d.session_type, d.world);
      store.saveDraft(buildDraft(today, steered, phaseInfo));
      focusIdx = null;
      announceWorld = true;
      return steered;
    }
    // The trainer's new program dropped the day of an untouched draft (even
    // one he picked by hand): there is nothing left to build it from, so it
    // follows the program to tonight's day. A touched draft keeps its work.
    if (d.date === today && !touched && !sheetOpen && !d.reopened && !store.livePlan().sessions[d.session_type]) {
      const lp = store.livePlan();
      const next = lp.sessions[steered] ? steered : lp.rotation[0];
      if (d.world) returnWorld(d.session_type, d.world);
      store.saveDraft(buildDraft(today, next, phaseInfo));
      focusIdx = null;
      announceWorld = true;
      return next;
    }
    if (d.date === today && !touched && !sheetOpen && !d.reopened && (d.coachStamp ?? null) !== coachStamp()) {
      const fresh = buildDraft(today, d.session_type, phaseInfo, d.world ?? null);
      fresh.deliberate = d.deliberate;
      fresh.startedAt = d.startedAt ?? fresh.startedAt;
      fresh.bodyweight = d.bodyweight ?? null;
      fresh.notes = d.notes ?? '';
      store.saveDraft(fresh);
      return fresh.session_type;
    }
    return d.session_type;
  }
  // Date rolled over a clean draft: that world was drawn but never trained —
  // put it back on top of the deck before drawing again. (Reopened drafts
  // can't reach here — the branch above keeps them — but the guard stays:
  // their world WAS trained and must never re-enter the pool.)
  if (d?.world && !dirty && !d.reopened) returnWorld(d.session_type, d.world);
  // Tonight already banked and no work in progress: do NOT auto-build the
  // next rotation session dated today — that swapped the world behind the
  // results overlay, burned a pool draw the user never saw, and made the app
  // answer "what do I do today?" with tomorrow's session. The next draft
  // (with its world draw + visible reveal) waits for an explicit start.
  if (store.history.some((e) => e.date === today && !e.supplemental)) {
    if (d) store.clearDraft(); // the stale clean draft's world was refunded above
    return null;
  }
  const type = engine.nextSession(store.livePlan(), store.history, { override: store.settings.dayOverride, coach: store.coach, today: todayStr() });
  store.saveDraft(buildDraft(today, type, phaseInfo));
  focusIdx = null;
  announceWorld = true;
  return type;
}

// ——— Night banked: tonight is in the books; tomorrow waits ———

function renderBanked(today, phaseInfo) {
  const entry = [...store.history].reverse().find((e) => e.date === today && !e.supplemental);
  const U = universeOf(entry.session_type);
  const W = worldDef(entry.session_type, entry.world ?? null);
  applyWorld(entry.session_type, entry.world ?? null);
  // The conquered world stays on stage; entrance plays once, then holds still.
  const worldKey = `banked:${entry.session_type}:${entry.world ?? ''}`;
  root.classList.toggle('no-entrance', worldKey === lastWorldKey);
  lastWorldKey = worldKey;
  const sessionName = store.livePlan()?.sessions[entry.session_type]?.name ?? store.plan?.sessions?.[entry.session_type]?.name ?? entry.session_type;
  const nextType = engine.nextSession(store.livePlan(), store.history, { override: store.settings.dayOverride, coach: store.coach, today: todayStr() });
  const nextName = store.livePlan().sessions[nextType]?.name ?? nextType;
  root.onclick = null;
  root.innerHTML = `
    <header class="world-head">
      <div class="world-name">${esc(W?.name ?? U?.name ?? sessionName)}</div>
      <div class="mission-line">${esc(U?.name ?? '')} — night ${liftNights().length} banked · ${fmtDate(today)}</div>
    </header>
    <section class="objective banked-hero">
      <div class="bk-stamp">Night banked</div>
      <div class="bk-big">${esc(sessionName)} is in the books.</div>
      <div class="bk-next">Next up: <b>${esc(nextName)}</b> — tomorrow.</div>
      <button class="btn quiet" id="bk-start">Start it now anyway</button>
    </section>`;
  $('#bk-start', root).addEventListener('click', () => {
    // Double-days stay possible — but only by explicit request, so the world
    // draw and its TONIGHT reveal happen where the user can actually see them.
    // `deliberate` keeps ensureDraft's banked reclaim off this draft.
    store.saveDraft({ ...buildDraft(today, nextType, phaseInfo), deliberate: true });
    focusIdx = null;
    announceWorld = true;
    render(root);
    renderDock();
  });
  renderDock(); // no draft → the finish bar clears itself
}

// Identity of the trainer review a draft was prescribed under — lets a clean
// draft notice that a fresher review has landed and rebuild itself.
// Which review AND which program version the prescriptions were built from —
// either moving means the numbers on the card may be stale.
// Whether the trainer's review may set this night's numbers: fresh, and
// written for the kind of phase in force (engine.prescribe's own test).
const coachApplies = (date, phaseInfo) => !!store.coach
  && engine.coachFresh(store.history, store.coach, date)
  && engine.coachPhaseMatches(store.livePlan(), store.coach, phaseInfo);
const coachStamp = () => `${store.coach?.generated_at ?? store.coach?.date ?? ''}|p${store.program?.version ?? 0}`;

function buildDraft(date, sessionType, phaseInfo, world = null) {
  // livePlan = the signed program plus every structural change the athlete
  // has accepted, so an approved swap or removal is in tonight's session.
  const plan = store.livePlan();
  const session = plan.sessions[sessionType] ?? { exercises: [] }; // a day the program no longer has builds empty, never throws
  const exercises = session.exercises.map((slot) => {
    const rx = engine.prescribe(plan, store.history, sessionType, slot, phaseInfo, store.coach);
    // THIS day's last visit — the visit the prescription was actually built
    // from — and, separately, the same lift done since on another day. They
    // are different facts and the card labels them differently; collapsing
    // them into one "LAST" line is what made the card contradict itself.
    // rx.source is the visit the prescription actually read (through the
    // engine's own calibration/deload fences). Re-deriving "most recent" here
    // with a looser fence is exactly how the card came to show one session
    // while the sentence underneath described another.
    const sameDay = rx.source ?? engine.lastPerformance(store.history, sessionType, slot.id, {});
    const anywhere = engine.lastPerformanceAnywhere(store.history, slot.id);
    const otherDay = anywhere && anywhere.entry !== sameDay?.entry ? anywhere : null;
    // Sets are rendered in the order they were PERFORMED — the same order the
    // engine read them in. Raw array order can differ (a corrected set gets
    // re-saved) and then the strip describes a night the prescription never saw.
    const strip = (perf) => perf ? {
      date: perf.entry.date,
      day: store.livePlan()?.sessions[perf.entry.session_type]?.name ?? store.plan?.sessions?.[perf.entry.session_type]?.name ?? perf.entry.session_type,
      sets: engine.performedOrder(perf.ex.sets),
      gym: perf.entry.gym ?? null, // where that night was lifted, if the app knew
      as: perf.ex.as && !engine.sameLiftName(perf.ex.as, perf.ex.name) ? perf.ex.as : null, // what he did in the slot that night
      tag: (store.livePlan().phases.find((p) => p.id === perf.entry.phase) ?? store.plan.phases.find((p) => p.id === perf.entry.phase))?.type === 'deload' ? 'deload' : null,
    } : null;
    const prev = strip(sameDay);
    const other = strip(otherDay);
    // The lifter's own most recent note on this exercise, resurfaced where it
    // was promised to matter: on the card, next time.
    const noted = engine.lastNotedPerformance(store.history, slot.id);
    return {
      prev,
      other,
      prevNote: noted ? { text: noted.ex.note, date: noted.entry.date } : null,
      id: slot.id,
      name: engine.exMeta(plan, slot.id).name,
      repMin: slot.repMin, repMax: slot.repMax, repUnit: slot.repUnit || null,
      rest: slot.rest || 90,
      superset: slot.superset ?? null, // paired lifts alternate, sharing one rest after each round
      basis: rx.basis, prevTop: rx.prevTop, note: rx.note || null, bump: rx.increment || 0,
      cross: rx.cross ?? null, // progress recognized from another day of the rotation
      coachRx: rx.coach ?? null, // the trainer's reason + review date, shown on the card
      srcDate: rx.source?.date ?? null, // the visit the standing rules copied from
      logNote: null, // the lifter's own per-exercise note; saved into the record and shown here next visit
      // the true post-grid percentage the engine computed (calibration/deload) —
      // labels state THIS, never a nominal 90/80 the rounding already broke
      pct: rx.pct ?? null,
      stalled: engine.isStalled(plan, store.history, sessionType, slot),
      inc: engine.increment(plan, slot.id) || 2.5,
      // rxWeight/rxReps: the engine's own prescription, kept per set so
      // validateSet can grant it immunity AND so an edit is detectable — a
      // weight the user dialed in must never be silently overwritten.
      // The trainer's own words on the slot (a tempo, a pause, "to failure")
      // and on single sets ("drop set"). Shown on the card as written.
      cue: typeof slot.note === 'string' && slot.note.trim() ? slot.note.trim() : null,
      sets: rx.sets.map((s) => ({ weight: s.weight, reps: s.reps, rxWeight: s.weight, rxReps: s.reps, ...(s.note ? { rxNote: s.note } : {}), done: false })),
    };
  });
  return {
    date, session_type: sessionType, world: world ?? pickWorld(sessionType),
    phase: phaseInfo.phase?.id ?? null, week: phaseInfo.week,
    startedAt: Date.now(),
    coachStamp: coachStamp(), // which trainer review these prescriptions used
    coachApplied: coachApplies(date, phaseInfo), // and whether it was allowed to set them
    programVersion: store.program?.version ?? 0, // and which program
    bodyweight: null, notes: '', exercises,
  };
}

// ——— Re-basing a live night on a changed program ———
// Accepting a trainer proposal used to call store.clearDraft(): every set he
// had logged tonight was deleted, with no warning and no undo — and it fired
// even when he DECLINED everything, because the clear sat outside the
// accepted branch. A structural change is a change to the program. It is
// never a reason to throw away work already performed.
//
// So the night is rebuilt under the live plan and every set he touched is
// carried across, in place. Two rules decide what survives:
//   - A set that is logged, skipped, or dialled away from the prescription is
//     HIS. It carries over exactly, and so does everything before it (the
//     untouched set he is standing on keeps its position in the strip).
//   - A lift the change removed from the program KEEPS the work already done
//     on it. A night that happened cannot be un-happened by a plan edit; its
//     remaining unperformed sets go, because the program no longer asks.
// Returns { sets } — the logged sets that came through — so the caller can
// tell him what survived instead of asking him to trust it, or { held: true }
// for a night this must not touch at all.
export function rebaseDraft() {
  const d = store.draft;
  if (!d?.exercises) return null;
  // A REOPENED night is him editing a night already banked. Its acts came from
  // that entry, not from the program, and a change he accepts today has no
  // business rewriting what he did last Tuesday — so it is held as it is.
  if (d.reopened) return { held: true };
  // A session the live plan no longer describes has nothing to rebuild from;
  // leaving the night alone beats throwing it away.
  if (!store.livePlan()?.sessions?.[d.session_type]) return { held: true };
  const phaseInfo = engine.phaseForDate(store.livePlan(), d.date, store.settings.phaseOverride);
  // Same date, same session, SAME WORLD: a fresh draw here would burn a world
  // out of the pool mid-night and swap the stage he is looking at.
  const fresh = buildDraft(d.date, d.session_type, phaseInfo, d.world ?? null);
  // Night-level facts belong to the night, not to the program.
  fresh.startedAt = d.startedAt ?? fresh.startedAt;
  fresh.bodyweight = d.bodyweight ?? null;
  fresh.notes = d.notes ?? '';
  if (d.deliberate) fresh.deliberate = true;
  if (d.origMins != null) fresh.origMins = d.origMins;

  const touched = (s) => s.done || s.skipped
    || (s.rxWeight != null && s.weight !== s.rxWeight)
    || (s.rxReps != null && s.reps !== s.rxReps);
  // Sets up to and including the last one he touched. Filtering instead would
  // slide set 3 into set 1's place when only set 3 was edited.
  // A lift swapped tonight keeps ALL its sets: they are the substitute's
  // numbers, and refilling them from the program's lift put one lift's
  // weights under another's name.
  const his = (x) => (typeof x.asTonight === 'string' ? x.sets
    : x.sets.slice(0, x.sets.reduce((n, s, i) => (touched(s) ? i : n), -1) + 1));
  // Same lift twice in one night (a superset pairs by slot) matches by
  // occurrence, so the second pairing never inherits the first one's sets.
  const seen = new Map();
  const take = (id) => {
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    return d.exercises.filter((x) => x.id === id)[n] ?? null;
  };
  const carried = new Set();
  for (const x of fresh.exercises) {
    const was = take(x.id);
    if (!was) continue;
    carried.add(was);
    const kept = his(was);
    // Sets beyond what he touched take the new prescription; a volume cut
    // below what he already did never deletes the extra sets he performed.
    x.sets = [...kept, ...x.sets.slice(kept.length)];
    if (was.logNote) x.logNote = was.logNote;
    if (typeof was.asTonight === 'string') x.asTonight = was.asTonight;
    if (was.adhoc) x.adhoc = was.adhoc;
  }
  // Work on a lift the change dropped: keep the act, keep the work, drop what
  // the program no longer asks for.
  for (let i = d.exercises.length - 1; i >= 0; i--) {
    const was = d.exercises[i];
    if (carried.has(was)) continue;
    const kept = his(was);
    if (!kept.some((s) => s.done) && !was.logNote) continue;
    fresh.exercises.splice(Math.min(i, fresh.exercises.length), 0, { ...was, sets: kept, offProgram: true });
  }

  store.saveDraft(fresh);
  focusIdx = null; // the order can have moved; land on the first act still owing
  return { sets: fresh.exercises.reduce((n, x) => n + x.sets.filter((s) => s.done).length, 0) };
}

function switchSession(type) {
  const today = todayStr();
  const phaseInfo = engine.phaseForDate(store.livePlan(), today, store.settings.phaseOverride);
  hideRestTimer();
  // Leaving a clean draft returns its unseen world to the pool — switching
  // universes back and forth must not burn through the deck. A reopened
  // draft's world is exempt even when clean: it came from a banked entry
  // (already trained), and refunding it would deal it out twice.
  const prev = store.draft;
  const prevDirty = prev?.exercises?.some((x) => x.sets.some((s) => s.done));
  if (prev?.world && !prevDirty && !prev.reopened) returnWorld(prev.session_type, prev.world);
  // Swapping the day is an explicit choice — never reclaimed as "banked"
  // even when tonight already has a logged entry.
  store.saveDraft({ ...buildDraft(today, type, phaseInfo), deliberate: true });
  focusIdx = null;
  announceWorld = true;
  render(root);
}

// ——— The world screen ———

// The "why this number" copy lives in views/preview.js and is imported here,
// so the exercise card and the whole-night preview can never drift apart.
// (x.prev is the card's own last-time strip; preview builds its own as
// x.last, and BASIS.seed reads whichever exists.)

// A label on EVERY card is not a label, it is wallpaper. Mark only the odd
// one out: when the whole night comes from the trainers, nothing is tagged
// (the receipt already says so once); when one lift didn't, THAT is the card
// worth flagging — and vice versa.
function oddOneOut(draft, x) {
  const loaded = draft.exercises.filter((e) => e.basis !== 'bodyweight');
  if (loaded.length < 2 || x.basis === 'bodyweight') return '';
  const coached = loaded.filter((e) => e.basis === 'coach').length;
  if (coached === 0 || coached === loaded.length) return ''; // uniform: says nothing
  const isCoach = x.basis === 'coach';
  const minorityIsCoach = coached * 2 <= loaded.length;
  if (isCoach !== minorityIsCoach) return '';
  return isCoach
    ? '<span class="chipper coach">trainer</span>'
    : '<span class="chipper">standing rules</span>';
}

// WHY THIS WEIGHT — collapsed by default. Mid-set with a rest timer running
// he needs the number and the button, not a paragraph; the reasoning is
// reference material he reads once, not every set. Open state is remembered
// per exercise so expanding it survives logging a set.
const whyOpen = new Set();
// The trainer's answer for THIS lift, on the lift. He asked "why four sets"
// on lateral raises twice, calves twice and the seated row twice; the answers
// sat under the brief, a screen away from the card he was asking on. Shows
// the latest review's answer to a note on this lift, and the reason the
// program gives for this slot's current shape (its most recent change).
function trainerWhy(x, sessionType) {
  const pkt = store.coach;
  const answer = (pkt?.answers ?? []).filter((a) => a?.answer && (a.scope === x.id || String(a.key ?? '').endsWith(`:${x.id}`))).pop() ?? null;
  const change = (store.program?.changes ?? []).filter((c) => c?.why && c.kind !== 'snapshot' && c.session === sessionType
    && (c.exercise === x.id || c.after?.id === x.id)).pop() ?? null;
  if (!answer && !change) return '';
  const sets = x.sets.length;
  return `<details class="why trainer-why" data-ex="${esc(x.id)}-t"${whyOpen.has(`${x.id}-t`) ? ' open' : ''}>
    <summary>Trainer: why this lift, ${sets} set${sets === 1 ? '' : 's'}${answer ? ' · your note answered' : ''}</summary>
    ${answer ? `<div class="basis-line"><b>You, ${esc(fmtDate(answer.date))}:</b> “${esc(answer.note)}”<br><b>Trainer:</b> ${esc(answer.answer)}</div>` : ''}
    ${change ? `<div class="basis-line"><b>${esc(fmtDate(change.date))}, program v${esc(String(change.version ?? ''))}:</b> ${esc(change.why)}</div>` : ''}
  </details>`;
}

// Machine taken, joint sore: swap the slot for TONIGHT ONLY, from the
// trainer's picks first, then lifts that train the same muscle the same way.
// Each option shows his last visit on it, and picking it loads those numbers
// into the sets he has not logged yet. Next visit, the card is back to the
// program's lift and its own history.
function swapSheet(idx) {
  const x = store.draft?.exercises[idx];
  if (!x) return;
  const plan = store.livePlan();
  const slot = plan.sessions?.[store.draft.session_type]?.exercises?.find((e) => e.id === x.id) ?? { id: x.id };
  const tonight = store.draft.exercises.map((e) => e.id);
  const alts = engine.alternatesFor(plan, slot, store.history, { exclude: tonight });
  const unit = unitOf(x.id);
  const standing = standingAs(x.id);
  const line = (a) => (a.last ? `${fmtDate(a.last.date)}${a.last.gym ? ` @ ${a.last.gym}` : ''}: ${setsLine(a.last.sets, unit)}` : 'not logged yet — pick a weight');
  openSheet(`
    <h2>Swap ${esc(x.name)} tonight</h2>
    <div class="sub">Tonight only. Next time the card is back to ${esc(x.name)} with its own weights.</div>
    <div class="opt-list">
      ${alts.map((a, i) => `<button class="opt" data-i="${i}"><span class="opt-main">${esc(a.name)}<span class="opt-sets num">${esc(line(a))}</span></span><span class="hint">${a.picked ? 'trainer’s pick' : 'same muscle'}</span></button>`).join('')}
    </div>
    <div class="card">
      <div class="field"><label>Something else</label>
        <input id="sw-other" placeholder="e.g. One-arm dumbbell row" autocapitalize="sentences">
      </div>
      <div class="row-btns">
        ${typeof x.asTonight === 'string' || standing ? `<button class="btn quiet" id="sw-undo">Back to ${esc(x.name)}</button>` : ''}
        <button class="btn primary" id="sw-go">Use it tonight</button>
      </div>
    </div>`, {
    onOpen(sheet, close) {
      const apply = (name, last) => {
        const ex = store.draft.exercises[idx];
        ex.asTonight = name;
        if (last?.sets?.length) {
          const inRange = last.sets.filter((q) => q.weight > 0 && q.reps >= (x.repMin ?? 1));
          const pool = inRange.length ? inRange : last.sets.filter((q) => q.weight > 0);
          const w = pool.length ? Math.max(...pool.map((q) => q.weight)) : null;
          const r = w != null ? Math.min(...pool.filter((q) => q.weight === w).map((q) => q.reps)) : null;
          for (const st of ex.sets) {
            if (st.done || w == null) continue;
            st.weight = w; st.rxWeight = w;
            if (r) st.reps = Math.max(x.repMin ?? 1, Math.min(x.repMax ?? r, r));
          }
        }
        store.saveDraft(store.draft);
        close(); render(root);
        toast(`“${name}” tonight only — next time it's ${x.name} again`, 'ok', 3200);
      };
      sheet.querySelectorAll('.opt[data-i]').forEach((b) => b.addEventListener('click', () => {
        const a = alts[Number(b.dataset.i)];
        if (a) apply(a.name, a.last);
      }));
      $('#sw-go', sheet).addEventListener('click', () => {
        const v = $('#sw-other', sheet).value.trim();
        if (v) apply(v, null);
      });
      $('#sw-undo', sheet)?.addEventListener('click', () => {
        const ex = store.draft.exercises[idx];
        delete ex.asTonight;
        store.saveDraft(store.draft);
        if (standing) store.setGymFact(x.id, { as: null });
        close(); render(root);
        toast(`back to ${x.name}`, 'ok', 2400);
      });
    },
  });
}

function whyBlock(x) {
  // the sentence quotes weights in the unit the card shows them in
  const body = BASIS[x.basis]?.({ ...x, unit: unitOf(x.id) }) ?? '';
  if (!body) return '';
  const plain = body.replace(/<[^>]+>/g, '');
  // short enough to just read? then no toggle — a control that saves nothing
  // is worse than the text it hides.
  if (plain.length <= 90) return `<div class="basis-line">${body}</div>`;
  const open = whyOpen.has(x.id);
  return `<details class="why"${open ? ' open' : ''} data-ex="${esc(x.id)}">
    <summary>Why ${fmtWUnit(Math.max(0, ...x.sets.map((s) => s.weight ?? s.rxWeight ?? 0)), unitOf(x.id))}${x.coachRx?.dissent ? ' · the room split' : ''}</summary>
    <div class="basis-line">${body}</div>
  </details>`;
}

function renderWorldScreen(draft, phaseInfo) {
  const U = universeOf(draft.session_type);
  const W = worldDef(draft.session_type, draft.world);
  // A reopened night of a day the trainer has since dropped still renders.
  const session = store.livePlan().sessions[draft.session_type] ?? store.plan?.sessions?.[draft.session_type] ?? { name: draft.session_type, exercises: [] };
  const isNext = engine.nextSession(store.livePlan(), store.history, { override: store.settings.dayOverride, coach: store.coach, today: todayStr() }) === draft.session_type;
  const phase = phaseInfo.phase;
  // A reopened night REPLACES its banked entry, so the header wears that
  // night's original chronological number — never history.length + 1, which
  // would claim a new night the re-finish never creates (finishSession makes
  // the same call on the results card).
  const nights = liftNights();
  const replacing = nights.findIndex((e) => store.entryPath(e) === store.entryPath(draft));
  const missionNo = replacing === -1 ? nights.length + 1 : replacing + 1;
  const x = draft.exercises[focusIdx];
  const curIdx = x.sets.findIndex((s) => !s.done && !s.skipped);
  const cur = curIdx === -1 ? null : x.sets[curIdx];
  const lastWarned = [...x.sets].reverse().find((s) => s.done && s.warn && !s.warnDismissed);

  // Universe furniture: the console is a different machine in every universe.
  // The Deep's panel wears a live depth gauge; the Atoll's radio has a tuning
  // needle — both sweep as sets get logged.
  const doneInEx = x.sets.filter((s) => s.done).length;
  const exPct = Math.round((doneInEx / Math.max(1, x.sets.length)) * 100);

  const streak = trainStreak(store.history, draft.date);
  const frameExtras = U.cls === 'deep'
    ? `<div class="depth-rail"><i class="dmark" style="top:${(6 + exPct * 0.86).toFixed(1)}%"></i></div>`
    : U.cls === 'atoll'
      ? `<div class="freq"><i class="needle" style="left:${(5 + exPct * 0.88).toFixed(1)}%"></i></div>`
      : '';

  // ONE notice on screen — the single most important thing tonight; the rest
  // wait one tap away in the briefing (priority: resuming > streak >
  // off-rotation > back-off week).
  // Fresh trainer flags (a pain note outranks every number) surface here.
  // Only this session's packet speaks here, and PAIN outranks everything —
  // the bar shows one notice, so a pain flag written second must not end up
  // hidden behind a "+1" chip while a volume note takes the stage.
  const pkt = store.coach;
  const coachFlags = engine.coachFresh(store.history, pkt, draft.date)
    && (!pkt?.session_expected || pkt.session_expected === draft.session_type)
    ? (pkt?.flags ?? []) : [];
  // Program changes he has not read yet. Nothing waits on him — the trainer
  // set them — but a changed program belongs on the screen he is looking at,
  // and a change to TONIGHT's session is the one that matters most.
  const unseen = store.unseenProgramChanges().filter((c) => c.kind !== 'snapshot');
  const tonightChanged = unseen.filter((c) => c.session === draft.session_type);
  // Trainer flags carry `who`, not a "Trainer: " stamp baked into the text —
  // the bar prepends the attribution to its ONE line, and the briefing groups
  // them under one header instead of printing the same word seven times.
  // Who set tonight's numbers in a deload/calibration week: the trainer's
  // overrides stand as written; every other lift is on the app's arithmetic.
  const weekNotice = (title, rule, short) => {
    const loaded = draft.exercises.filter((e) => e.basis !== 'bodyweight');
    const byTrainer = loaded.filter((e) => e.basis === 'coach').length;
    if (!byTrainer) return `${title} — ${rule}`;
    if (byTrainer === loaded.length) return `${title} — your trainer set every lift’s numbers tonight`;
    return `${title} — your trainer set ${byTrainer} of ${loaded.length} lifts; the rest are on ${short}`;
  };
  const noticeList = [
    ...coachFlags.filter((f) => f.kind === 'pain').map((f) => ({ p: 0, k: 'coach', who: 'trainer', ic: 'warn', txt: f.note ?? 'check this before you lift' })),
    unseen.length ? { p: 1, k: 'program', ic: 'pencil', who: 'trainer', changes: unseen,
      txt: tonightChanged.length
        ? `changed tonight’s program: ${tonightChanged.length === 1 ? 'one change' : `${tonightChanged.length} changes`} — tap to read why`
        : `changed your program: ${unseen.length === 1 ? 'one change' : `${unseen.length} changes`} — tap to read why` } : null,
    draft.date !== todayStr() ? { p: 1, k: 'resume', ic: 'hourglass', txt: `Resuming ${fmtDate(draft.date)} — finishing that night’s log` } : null,
    ...coachFlags.filter((f) => f.kind !== 'pain').map((f) => ({ p: 2, k: 'coach', who: 'trainer', ic: 'warn', txt: f.note ?? f.kind ?? 'see this morning’s review' })),
    // A hand lock no longer hides the trainer (7 Dec), but it still stamps
    // his log with the locked phase and drives the app's own numbers on any
    // lift the review does not set. Say so while it differs from the calendar.
    (() => {
      if (!phaseInfo.override || !phase) return null;
      const cal = engine.phaseForDate(store.livePlan(), draft.date).phase;
      if (!cal || cal.id === phase.id) return null;
      const pkt0 = store.coach;
      const inForce = !!pkt0 && engine.coachFresh(store.history, pkt0, draft.date) && engine.coachPhaseMatches(store.livePlan(), pkt0, phaseInfo);
      const tail = inForce ? 'The trainer’s review still sets tonight’s numbers.'
        : phase.type === 'deload' && pkt0 && engine.coachFresh(store.history, pkt0, draft.date) ? 'A lock to a deload sets the trainer’s review aside: tonight is the lighter week.'
          : 'No fresh trainer review tonight, so the numbers come from the app’s rules for the locked phase.';
      return { p: 2, k: 'lock', ic: 'gauge', txt: `Phase locked by hand to ${phase.name}; the calendar says ${cal.name}. ${tail} Tap the phase tag to go back to Automatic.` };
    })(),
    // Rest is the trainer's call when its review is in force (2026-12-07);
    // the six-night nudge is the app's own fallback for when it is not.
    streak >= 6 && !draft.coachApplied ? { p: 3, k: 'streak', ic: 'moon', txt: `${streak} straight nights — take the rest day. The rotation pauses, nothing is lost.` } : null,
    isNext ? null : { p: 4, k: 'offrot', ic: 'compass', txt: 'Off the rotation tonight — allowed. Days get pushed, never skipped.' },
    // The deload/calibration arithmetic below is the APP's rule. When the
    // trainer's review sets tonight, its numbers stand as written and the
    // notice must not promise a cut they do not make.
    phase?.type === 'deload' ? { p: 5, k: 'deload', ic: 'snowflake', txt: weekNotice('Deload week', 'target −20% load (rounded down to each lift’s own step), 60% sets', 'the deload’s −20% load and 60% sets') } : null,
    phase?.type === 'calibration' ? { p: 5, k: 'cal', ic: 'gauge', txt: weekNotice('Calibration week', 'seeds at ~90%, rounded down to each lift’s own step', 'seeds at ~90%') } : null,
    // Array#sort is stable, so packet order survives within a rank.
  ].filter(Boolean).sort((a, b) => (a.p ?? 9) - (b.p ?? 9));
  const topNotice = noticeList[0];

  // The trainer writes reps set by set (a pyramid, a drop set, 5s then 20s);
  // when it set this lift tonight, the label is its numbers, not the slot's
  // nominal range.
  const coachReps = x.basis === 'coach' ? [...new Set(x.sets.map((q) => q.rxReps).filter((r) => r != null))] : [];
  const repRange = coachReps.length ? coachReps.join('/') : `${x.repMin === x.repMax ? x.repMin : `${x.repMin}–${x.repMax}`}`;
  const repUnitTxt = repLabel(x.repUnit);
  // The unit this machine reads in and what he actually does in the slot at
  // THIS gym — both his own facts, both one tap to change on the card.
  const unit = unitOf(x.id);
  const as = asOf(x.id);
  const gym = gymName();
  const loaded = x.basis !== 'bodyweight' && !store.livePlan()?.exercises?.[x.id]?.bodyweight;
  // A last-time strip from a different gym is a reading from other hardware —
  // say so beside the date instead of letting the number pass as this room's.
  const gymTag = (p) => (p?.gym && gym && p.gym !== gym ? ` · @ ${esc(p.gym)}` : '');

  // The moment of earning survives .no-entrance: the set logged (or un-skip
  // restored) within the last ~1.5s renders as .fresh, and the CSS replays its
  // pop even though the rest of the stage holds still. The `at` timestamp the
  // engine already stamps on logged sets is the whole mechanism.
  const nowMs = Date.now();
  const isFresh = (s) => (s.at && nowMs - s.at < 1500) || (s.unskippedAt && nowMs - s.unskippedAt < 1500);
  const freshField = freshEdit && nowMs - freshEdit.at < 1500 ? freshEdit.field : null;

  root.innerHTML = `
    <header class="world-head">
      <div class="world-name">${esc(W.name)}</div>
      <div class="mission-line">${esc(U.name)} — ${esc(session.name)} · night ${missionNo} · ${fmtDate(draft.date)}</div>
      <button class="gym-chip${gym ? '' : ' unset'}" id="gym-chip">${gym ? `@ ${esc(gym)}` : 'Which gym tonight?'}</button>
    </header>
    ${topNotice ? `
    <div class="notice" id="notice-bar" role="button" tabindex="0">
      <span class="n-ic" aria-hidden="true">${ICONS[topNotice.ic] ?? ''}</span>
      <span class="n-txt">${topNotice.who === 'trainer' ? 'Trainer: ' : ''}${esc(topNotice.txt)}</span>
      ${noticeList.length > 1 ? `<span class="n-more">+${noticeList.length - 1}</span>` : ''}
      ${topNotice.k === 'resume' ? `<button id="resume-discard">Discard</button>` : ''}
    </div>` : ''}

    <section class="objective ${navDir === 'next' ? 'slide-next' : navDir === 'prev' ? 'slide-prev' : ''}">
      ${frameExtras}
      <div class="obj-top">
        <button class="count" id="open-brief">Act <b>${focusIdx + 1}</b> of ${draft.exercises.length}<span class="dn">▾</span></button>
        <div class="obj-pg">
          <button class="pg" id="pg-prev" aria-label="previous act" ${focusIdx === 0 ? 'disabled' : ''}>${ICONS.chevL}</button>
          <button class="pg" id="pg-next" aria-label="next act" ${focusIdx === draft.exercises.length - 1 ? 'disabled' : ''}>${ICONS.chevR}</button>
        </div>
      </div>
      <h1 class="obj-name"><button id="open-howto" data-ex="${esc(x.id)}">${esc(as || x.name)}<span class="qm">?</span></button></h1>
      ${as ? `<div class="obj-as">in place of <b>${esc(x.name)}</b> — ${typeof x.asTonight === 'string' ? 'tonight only' : `standing swap${gym ? ` at ${esc(gym)}` : ''}, tap “swap” to end it`}</div>` : ''}
      <div class="obj-meta">
        <span class="chipper">${x.sets.length} × ${repRange}${repShort(x.repUnit)}</span>
        ${loaded ? `<button class="chipper unit-chip" id="unit-chip" aria-label="switch this machine between pounds and kilograms"><b>${unit}</b><i>⇄ ${unit === 'kg' ? 'lb' : 'kg'}</i></button>` : ''}
        ${oddOneOut(draft, x)}
        ${x.stalled ? '<span class="chipper warn">stalled</span>' : ''}
        ${x.basis === 'verify' ? '<span class="chipper warn">verify</span>' : ''}
        <button class="chipper note-chip${x.logNote ? ' has' : ''}" id="ex-note" data-oi="${focusIdx}">${x.logNote ? `${ICONS.pencil} note` : `${ICONS.pencil} add note`}</button>
        ${x.adhoc ? '' : `<button class="chipper swap-chip${as ? ' has' : ''}" id="ex-swap" data-oi="${focusIdx}">⇄ ${as ? 'swapped' : 'taken? swap'}</button>`}
      </div>
      ${x.cue ? `<div class="basis-line trainer-cue"><b>Trainer:</b> ${esc(x.cue)}</div>` : ''}
      ${trainerWhy(x, draft.session_type)}
      ${(() => {
        const p = supersetPartner(draft, x);
        if (!p) return '';
        return `<div class="ss-strip"><div class="ss-line"><span class="ss-tag">SUPERSET</span><span class="ss-txt">straight into <b>${esc(p.name)}</b> — rest after both</span></div><button class="ss-jump" id="ss-jump" data-oi="${draft.exercises.indexOf(p)}">${esc(p.name)} ⇄</button></div>`;
      })()}
      <!-- A lift an accepted change took OUT of the program, still on the
           card because he had already worked it tonight. Saying so is the
           whole point: the alternative is an act sitting there with no
           explanation for why the program no longer lists it. -->
      ${x.offProgram ? `<div class="basis-line">Taken out of the program by a change you accepted — the ${x.sets.filter((s) => s.done).length} set${x.sets.filter((s) => s.done).length === 1 ? '' : 's'} you already logged still bank tonight</div>` : ''}
      ${x.prev || x.other || x.prevNote ? `
      <div class="last-strip">
        ${x.prev ? `
        <div class="ls-r"><b>${esc((x.prev.day || 'last').toUpperCase())}</b><span class="d">${fmtDate(x.prev.date)}${x.prev.tag ? ` · ${x.prev.tag}` : ''}${gymTag(x.prev)}${x.prev.as ? ` · ${esc(x.prev.as)}` : ''}</span></div>
        <div class="ls-sets num">${esc(setsLine(x.prev.sets, unit, x.repUnit))}</div>` : ''}
        ${x.other ? `
        <div class="ls-r ls-other"><b>${esc(x.other.day.toUpperCase())}</b><span class="d">${fmtDate(x.other.date)}${x.other.tag ? ` · ${x.other.tag}` : ''}${gymTag(x.other)}${x.other.as ? ` · ${esc(x.other.as)}` : ''}</span></div>
        <div class="ls-sets num ls-other-sets">${esc(setsLine(x.other.sets, unit, x.repUnit))}</div>` : ''}
        ${x.prevNote ? `<div class="ls-note">${ICONS.pencil} ${noteReceipt(x.prevNote.date)}</div>` : ''}
        ${whyBlock(x)}
      </div>` : whyBlock(x)}

      ${x.sets.some((s) => s.done) ? `
        <div class="trophy-note">${esc(U.copy.trophyNote)}</div>
        <div class="trophies">
          ${x.sets.map((s, si) => s.done ? `<button class="trophy${isFresh(s) ? ' fresh' : ''}" data-si="${si}"><span class="num">${fmtWU(s.weight, unit)}×${s.reps}${repShort(x.repUnit)}${s.pr ? ' ★' : ''}</span><span class="tb">↩ tap again to take back</span></button>` : '').join('')}
        </div>` : ''}

      ${lastWarned ? `<div class="warnbox">${ICONS.warn} ${esc(lastWarned.warn)}<button class="dismiss" id="warn-dismiss" aria-label="dismiss warning">${ICONS.close}</button></div>` : ''}

      ${cur ? `
      <div class="console" id="console">
        <div class="striker"></div>
        <div class="c-target"><b>Set ${curIdx + 1} of ${x.sets.length}</b> · target ${coachReps.length && cur.rxReps != null ? cur.rxReps : repRange} ${repUnitTxt}</div>
        ${cur.rxNote ? `<div class="basis-line set-cue"><b>This set:</b> ${esc(cur.rxNote)}</div>` : ''}
        <!-- EVERY set's target for this lift, not just the one you're on.
             Logged sets strike through, the current one is boxed — so "what
             am I doing on this exercise tonight" is answered on the card
             itself instead of two taps away in the briefing. -->
        <div class="set-plan">
          ${x.sets.map((s, si) => {
            // The LIVE weight, not the engine's opening bid. Reading rxWeight
            // first pinned this strip to the prescription while the console
            // right underneath showed the number he had actually dialled in —
            // 10 across the strip, 10.5 in the console, one card. The weight
            // now tracks the edit exactly as the reps beside it always have.
            const w = s.weight ?? s.rxWeight;
            const txt = w == null ? '—' : (w === 0 ? 'BW' : fmtWU(w, unit));
            const cls = s.done ? 'done' : s.skipped ? 'skip' : si === curIdx ? 'cur' : '';
            const edited = s.rxWeight != null && s.weight !== s.rxWeight;
            return `<span class="sp-set ${cls}${edited ? ' edited' : ''}"><b class="num">${txt}</b><i>×${s.reps}${repShort(x.repUnit)}</i></span>`;
          }).join('')}
        </div>
        <div class="c-vals">
          <button class="g-val${freshField === 'weight' ? ' fresh' : ''}" id="g-w">${cur.weight == null ? '—' : fmtWU(cur.weight, unit)}<u>${unit}</u></button>
          <span class="c-x">×</span>
          <button class="g-val${freshField === 'reps' ? ' fresh' : ''}" id="g-r">${cur.reps}<u>${repLabel(x.repUnit)}</u></button>
        </div>
        <button class="g-log" id="g-log">${esc(U.copy.log)}</button>
        <button class="g-skip" id="g-skip">Skip this set</button>
        <div class="set-pips" id="set-pips">
          ${x.sets.map((s, si) => `<i class="pip ${s.done ? 'done' : s.skipped ? 'skip' : si === curIdx ? 'cur' : ''}${isFresh(s) ? ' fresh' : ''}" data-si="${si}" style="--i:${si}"></i>`).join('')}
        </div>
        ${x.sets.some((s) => s.skipped) ? `<div class="basis-line unskip-hint">${x.sets.filter((s) => s.skipped).length} skipped — tap a crossed pip to bring one back</div>` : ''}
      </div>` : `
      <div class="obj-done">
        <div class="big">${esc(U.copy.objDone)}!</div>
        ${x.sets.some((q) => q.skipped) ? `<div class="basis-line">${x.sets.filter((q) => q.skipped).length} skipped — tap a crossed pip below to bring one back</div><div class="set-pips" id="set-pips">${x.sets.map((q, si) => `<i class="pip ${q.done ? 'done' : q.skipped ? 'skip' : ''}${isFresh(q) ? ' fresh' : ''}" data-si="${si}" style="--i:${si}"></i>`).join('')}</div>` : ''}
        ${focusIdx < draft.exercises.length - 1 ? `<button class="btn primary" id="od-next">Next act</button>` : `<div class="basis-line">Every act cleared — ${esc(U.copy.finish.toLowerCase())} below</div>`}
      </div>`}
    </section>

    <div class="obj-dots">
      ${draft.exercises.map((e, i) => {
        const st = e.sets.every((s) => s.done) ? 'done' : e.sets.some((s) => s.done) ? 'part' : '';
        return `<button class="odot ${st} ${i === focusIdx ? 'cur' : ''}" data-oi="${i}" aria-label="${esc(e.name)}"></button>`;
      }).join('')}
    </div>`;

  wire(draft, x, curIdx, noticeList);
}

function wire(draft, x, curIdx, noticeList = []) {
  root.onclick = null;
  const U = universeOf(draft.session_type);
  $('#open-brief', root).addEventListener('click', briefingSheet);
  // remember which explanations he opened, so logging a set doesn't slam them
  root.querySelector('details.why')?.addEventListener('toggle', (e) => {
    const id = e.currentTarget.dataset.ex;
    if (e.currentTarget.open) whyOpen.add(id); else whyOpen.delete(id);
  });
  $('#open-howto', root).addEventListener('click', (e) => howtoSheet(e.currentTarget.dataset.ex));
  $('#ex-note', root)?.addEventListener('click', (e) => exerciseNoteSheet(Number(e.currentTarget.dataset.oi)));
  $('#ex-swap', root)?.addEventListener('click', (e) => swapSheet(Number(e.currentTarget.dataset.oi)));
  $('#gym-chip', root)?.addEventListener('click', () => gymSheet());
  $('#unit-chip', root)?.addEventListener('click', () => {
    const next = unitOf(x.id) === 'kg' ? 'lb' : 'kg';
    store.setGymFact(x.id, { unit: next });
    haptic(6); sfx('tap');
    render(root);
    toast(`${x.name} now reads in ${next === 'kg' ? 'kilograms' : 'pounds'}${gymName() ? ` at ${gymName()}` : ''} — same weights, shown in ${next}`, 'ok', 2600);
  });
  $('#ss-jump', root)?.addEventListener('click', (e) => {
    const t = Number(e.currentTarget.dataset.oi);
    navDir = t >= focusIdx ? 'next' : 'prev';
    focusIdx = t;
    render(root);
  });
  $('#notice-bar', root)?.addEventListener('click', (e) => {
    if (e.target.closest('#resume-discard')) return; // Discard owns its tap
    // A LONE program-change notice goes STRAIGHT to the changes, not to a
    // list of one that then makes him go find it. But the bar wears a "+N"
    // chip when other notices exist, and jumping past them made that chip a
    // lie: on 2026-08-14 the flag saying every load would be cut 20% the
    // following Monday sat behind it, reachable only by another route. With
    // company, the tap opens the list — where the program row still jumps.
    if (noticeList.length === 1 && noticeList[0]?.k === 'program') {
      openProgramSheet();
      return;
    }
    noticesSheet(noticeList);
  });
  $('#resume-discard', root)?.addEventListener('click', () => {
    confirmSheet({
      title: `Discard ${fmtDate(draft.date)}?`,
      body: 'Its logged sets are dropped and today starts fresh.',
      confirmLabel: 'Discard', danger: true,
      onConfirm() { hideRestTimer(); store.clearDraft(); focusIdx = null; render(root); renderDock(); },
    });
  });
  // A true sideways SCROLL of the deck: the outgoing card is cloned in place
  // and travels off as the incoming card travels in, both a full width in
  // lockstep. The clone is inert (no ids, no pointer events) and dies the
  // moment it lands; a rapid second tap removes any clone still in flight, so
  // at most one ever exists.
  const paginate = (target, dir) => {
    const d = dir ?? (target > focusIdx ? 'next' : 'prev');
    navDir = d;
    haptic(4);
    sfx('nav');

    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    root.querySelector('.objective-ghost')?.remove();
    const old = reduced ? null : root.querySelector('.objective');
    // .view is the offsetParent, so these are layout coords in the scroll
    // container — MUST be read before render() detaches the node.
    const pos = old ? { top: old.offsetTop, left: old.offsetLeft, width: old.offsetWidth } : null;
    focusIdx = target;
    const st = root.scrollTop;
    render(root); // the fresh card takes slide-next/prev from navDir
    root.scrollTop = st;
    if (!old) return;
    old.classList.remove('slide-next', 'slide-prev');
    old.classList.add('objective-ghost', d === 'next' ? 'ghost-out-next' : 'ghost-out-prev');
    old.setAttribute('aria-hidden', 'true');
    old.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id')); // no duplicate ids
    Object.assign(old.style, {
      position: 'absolute', top: `${pos.top}px`, left: `${pos.left}px`, width: `${pos.width}px`,
      margin: '0', zIndex: '3', pointerEvents: 'none',
    });
    root.appendChild(old);
    const kill = () => old.remove();
    old.addEventListener('animationend', kill, { once: true });
    setTimeout(kill, 700); // fallback: animationend never fires on a hidden tab
  };
  $('#pg-prev', root)?.addEventListener('click', () => paginate(focusIdx - 1, 'prev'));
  $('#pg-next', root)?.addEventListener('click', () => paginate(focusIdx + 1, 'next'));
  // Horizontal swipe on the whole card = prev/next act — the reachable,
  // game-like alternative to the top-right pagers (flicking the case file /
  // scroll / order ticket; the dual-card slide sells the physics). 64px
  // travel, 2:1 axis dominance, and never from a touch that started on a
  // button or the sideways-scrolling trophy shelf.
  const objEl = root.querySelector('.objective');
  if (objEl) {
    let sx = 0, sy = 0, swipeDead = false;
    objEl.addEventListener('touchstart', (e) => {
      swipeDead = !!e.target.closest('button, .trophies');
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
    }, { passive: true });
    objEl.addEventListener('touchend', (e) => {
      if (swipeDead) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - sx;
      const dy = t.clientY - sy;
      if (Math.abs(dx) < 64 || Math.abs(dx) < 2 * Math.abs(dy)) return;
      const target = focusIdx + (dx < 0 ? 1 : -1);
      if (target < 0 || target >= draft.exercises.length) return;
      paginate(target, dx < 0 ? 'next' : 'prev');
    }, { passive: true });
  }
  $('#od-next', root)?.addEventListener('click', () => paginate(defaultFocus(store.draft), 'next'));
  root.querySelectorAll('.odot').forEach((d) => d.addEventListener('click', () => {
    const t = Number(d.dataset.oi);
    if (t !== focusIdx) paginate(t);
  }));
  // Two-step un-log: a trophy is a banked set — the costliest accidental tap
  // in the app. First tap arms the chip (wobble + plain-English "tap again"),
  // second tap within 2s takes it back; unlogSet's UNDO toast still covers
  // the true accident. Two-step prevents, undo recovers.
  root.querySelectorAll('.trophy').forEach((t) => t.addEventListener('click', () => {
    if (t.dataset.armed) {
      clearTimeout(Number(t.dataset.armed));
      unlogSet(x, x.sets[Number(t.dataset.si)]);
      return;
    }
    root.querySelectorAll('.trophy.armed').forEach((o) => {
      o.classList.remove('armed');
      clearTimeout(Number(o.dataset.armed));
      delete o.dataset.armed;
    });
    haptic(5);
    sfx('tap');
    t.classList.add('armed');
    t.dataset.armed = String(setTimeout(() => {
      t.classList.remove('armed');
      delete t.dataset.armed;
    }, 2000));
  }));
  $('#set-pips', root)?.addEventListener('click', (e) => {
    // The drawn pips stay tiny and world-styled (6px-wide dojo tallies,
    // dumplings, chairlift chairs) — the whole padded row is the touch strip,
    // and any tap inside it restores the nearest skipped pip within 28px.
    let pip = e.target.closest('.pip.skip');
    if (!pip) {
      let bestD = 29;
      for (const p of e.currentTarget.querySelectorAll('.pip.skip')) {
        const r = p.getBoundingClientRect();
        const d = Math.abs(e.clientX - (r.left + r.width / 2));
        if (d < bestD) { bestD = d; pip = p; }
      }
    }
    if (!pip) return;
    const restored = x.sets[Number(pip.dataset.si)];
    restored.skipped = false;
    restored.unskippedAt = Date.now(); // the restored pip pops back in (.fresh)
    store.saveDraft(store.draft);
    haptic(6);
    sfx('tap');
    render(root);
    renderDock();
  });
  $('#warn-dismiss', root)?.addEventListener('click', () => {
    const s = [...x.sets].reverse().find((q) => q.done && q.warn && !q.warnDismissed);
    if (s) { s.warnDismissed = true; store.saveDraft(store.draft); render(root); }
  });
  if (curIdx !== -1) {
    const cur = x.sets[curIdx];
    $('#g-w', root).addEventListener('click', () => editValue(x, cur, curIdx, 'weight'));
    $('#g-r', root).addEventListener('click', () => editValue(x, cur, curIdx, 'reps'));
    $('#g-log', root).addEventListener('click', () => {
      if (cur.weight == null) return editValue(x, cur, curIdx, 'weight');
      logSet(x, cur, U);
    });
    $('#g-skip', root)?.addEventListener('click', () => {
      cur.skipped = true;
      store.saveDraft(store.draft);
      haptic(6);
      sfx('tap');
      render(root);
      renderDock();
    });
  }
}

// ——— Set actions ———

// ONE TAP CHANGES ONE SET. Editing set 1 used to drag every later set that
// shared its weight with it, and on a flat prescription that is every set —
// he dialled one number and watched four move. An earlier build was worse
// still and overwrote later sets that had never matched. So the write is this
// function and nothing else: the tapped set, and no weight he did not dial.
// It returns the later sets still asking for a different number, which is
// what the toast offers to move — the offer is separate from the write, which
// is what makes the rule checkable outside a browser.
export function setWeight(x, si, lb) {
  const s = x.sets?.[si];
  if (!s) return [];
  s.weight = lb;
  return x.sets.slice(si + 1).filter((q) => !q.done && !q.skipped && (q.weight ?? q.rxWeight ?? null) !== lb);
}

// He tapped the offer. A set logged or skipped between the toast appearing and
// the tap landing is no longer his to overwrite, so it is re-checked here
// rather than trusted from when the list was built. Returns what moved.
export function spreadWeight(x, rest, lb) {
  const moved = rest.filter((q) => !q.done && !q.skipped && x.sets.includes(q));
  for (const q of moved) q.weight = lb;
  return moved;
}

function editValue(x, s, si, field) {
  const isW = field === 'weight';
  // The trainer's ask for this set when its review set the lift; the slot's
  // nominal range otherwise (same rule as the console's target).
  const repTxt = x.basis === 'coach' && s.rxReps != null ? `${s.rxReps}`
    : x.repMin === x.repMax ? `${x.repMin}` : `${x.repMin}–${x.repMax}`;
  const unitTxt = repWord(x.repUnit);
  const unit = unitOf(x.id);
  const later = x.sets.slice(si + 1).filter((q) => !q.done && !q.skipped);
  numpadSheet({
    title: `${asOf(x.id) || x.name} — set ${si + 1}`,
    sub: isW
      ? `target ${repTxt} ${unitTxt}${later.length ? ` — set ${si + 1} only` : ''}`
      : unitTxt,
    value: isW ? (s.weight == null ? 0 : (unit === 'kg' ? Math.round(engine.toKg(s.weight) * 100) / 100 : s.weight)) : s.reps,
    unit: isW ? unit : repShort(x.repUnit).trim(),
    units: isW ? ['lb', 'kg'] : null,
    // the step at THIS set's weight (a 60 lb dumbbell walks in 5s, 15 lb in 2.5s)
    step: isW ? (engine.increment(store.livePlan(), x.id, s.weight ?? null) || x.inc) : 1,
    stepKg: isW ? engine.DEFAULT_KG_STEP : 1,
    decimals: isW,
    max: isW ? 9999 : (x.repUnit === 'm' || x.repUnit === 'yd' ? 99999 : 999),
    onUnit(u) {
      // the toggle inside the numpad is the same fact as the chip on the card
      if (u !== unitOf(x.id)) store.setGymFact(x.id, { unit: u });
    },
    onConfirm(v, u) {
      if (isW) {
        const lb = u === 'kg' ? engine.roundW(engine.toLb(v)) : engine.roundW(v);
        const rest = setWeight(x, si, lb);
        toast(`${fmtWUnit(lb, u)} set for set ${si + 1}${later.length ? ' only' : ''}`, 'ok', rest.length ? 6000 : 2400, rest.length ? {
          action: {
            label: `${rest.length === 1 ? 'Set' : 'Sets'} ${setNums(rest.map((q) => x.sets.indexOf(q) + 1))} too`,
            fn() {
              const moved = spreadWeight(x, rest, lb);
              if (!moved.length) return toast('Those sets are already in the books', 'bad');
              store.saveDraft(store.draft);
              haptic(6);
              sfx('tap');
              toast(`${fmtWUnit(lb, u)} across ${moved.length === 1 ? 'set' : 'sets'} ${setNums(moved.map((q) => x.sets.indexOf(q) + 1))}`);
              render(root);
            },
          },
        } : {});
      } else s.reps = Math.round(v);
      // the confirmed number pops back on the card — the .fresh mechanism
      // replays val-pop through .no-entrance
      freshEdit = { field, at: Date.now() };
      store.saveDraft(store.draft);
      render(root);
    },
  });
}

function draftBest(exId) {
  let best = 0;
  for (const x of store.draft.exercises) {
    if (x.id !== exId) continue;
    for (const s of x.sets) if (s.done && s.reps >= 1 && s.weight > best) best = s.weight;
  }
  return best;
}

// The other lift in x's superset (or null). Pairs share a `superset` id.
function supersetPartner(draft, x) {
  if (!x?.superset || !draft?.exercises) return null;
  return draft.exercises.find((e) => e !== x && e.superset === x.superset) ?? null;
}

function logSet(x, s, U) {
  const now = Date.now();
  if (now - lastLogAt < 400) return; // double-tap = one set
  lastLogAt = now;
  // Capture WHEN this set's work began — the bell of the rest that preceded it
  // (the lifter starts the set on the bell). Read before any timer is hidden.
  // With it, the gap to the previous set splits honestly into rest (prev→bell)
  // and work (bell→now); without it the whole gap was silently called "rest".
  const bellAt = restBellAt();
  // A RECORD BELONGS TO THE MOVEMENT THAT SET IT. Fenced on `as` — what he is
  // doing in this slot at this gym — so a 45 lb kettlebell swing logged in the
  // Calf Press slot is neither crowned a PR against nothing nor measured
  // against a 300 lb calf press.
  const bestBefore = Math.max(engine.allTimeBest(store.history, x.id, { as: asOf(x.id) })?.weight ?? 0, draftBest(x.id));
  s.done = true;
  // First log stamps the performance time; an unlog→edit→relog CORRECTION
  // keeps the original stamp. Restamping here let a routine typo fix scramble
  // the performed order the engine now trusts — a rep edit after set 3 made
  // set 1 "newest", and the envelope inflated the next session off the fake
  // dip (found by the v45 adversarial review, repro'd against real data).
  s.at ??= Date.now();
  // Stamp the work-start bell once, alongside s.at, so an unlog→edit→relog
  // correction keeps the original timing. Only when the bell is in the past and
  // after the previous stamp — a future/absent deadline means we can't split
  // this interval, so we leave it unmeasured rather than record a guess.
  if (s.restEndedAt == null && bellAt != null && bellAt <= s.at) s.restEndedAt = bellAt;
  // Hand validateSet the context it needs to be fair: the current phase (a
  // deload weight is light ON PURPOSE) and the engine's own prescription
  // (the app must never call its own number a typo).
  const phase = store.livePlan().phases.find((p) => p.id === store.draft.phase) ?? null;
  const warnings = engine.validateSet(store.livePlan(), store.history, x.id, s.weight ?? 0, s.reps, { phase, prescribed: s.rxWeight ?? null, prescribedReps: s.rxReps ?? null, repUnit: x.repUnit ?? null });
  s.warn = warnings.length ? warnings.map((w) => w.msg).join(' — ') : null;
  s.warnDismissed = false;
  s.pr = !warnings.length && !x.adhoc && s.reps >= 1 && bestBefore > 0 && (s.weight ?? 0) > bestBefore;
  s.repPr = !s.pr && !warnings.length && !x.adhoc && engine.isRepPR(store.history, x.id, s.weight ?? 0, s.reps, { as: asOf(x.id) });
  if (s.repPr) s.pr = true; // rep PRs at a held weight count as records too
  store.saveDraft(store.draft);
  haptic(s.pr ? [15, 40, 25] : 12);
  sfx(s.pr ? 'pr' : 'log');

  const finishedObjective = x.sets.every((q) => q.done || q.skipped);
  render(root);
  const anchor = root.querySelector('.console, .obj-done');
  if (anchor) {
    const r = anchor.getBoundingClientRect();
    // scroll only if the console left the viewport — never yank a stable page
    if (r.top < 0 || r.bottom > window.innerHeight - 140) {
      anchor.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
  }
  const consoleEl = document.getElementById('console');
  consoleEl?.classList.add('struck');
  burstAt(consoleEl?.querySelector('.g-log') ?? root.querySelector('.obj-done'), { pr: s.pr });

  if (s.pr) {
    prOverlay(U.copy.pr, s.repPr ? `${fmtWU(s.weight, unitOf(x.id))}×${s.reps}${repShort(x.repUnit)}` : fmtWUnit(s.weight, unitOf(x.id)));
    // the whole world reacts: scene sprites surge, panels shake (CSS per universe)
    document.documentElement.classList.add('pr-moment');
    setTimeout(() => document.documentElement.classList.remove('pr-moment'), 3000);
  }

  const remaining = store.draft.exercises.reduce((n, ex) => n + ex.sets.filter((q) => !q.done && !q.skipped).length, 0);

  // Superset: after the FIRST lift of a round, go straight into the partner —
  // no rest between the pair — and rest only once both halves are done. The
  // partner "owes" this round when it has logged fewer sets than the lift just
  // finished, so it works whichever of the two you start with.
  const partner = supersetPartner(store.draft, x);
  const partnerOwesRound = !!partner
    && partner.sets.some((q) => !q.done && !q.skipped)
    && partner.sets.filter((q) => q.done || q.skipped).length < x.sets.filter((q) => q.done || q.skipped).length;
  if (partnerOwesRound && remaining > 0) {
    hideRestTimer(); // no rest inside the pair
    focusIdx = store.draft.exercises.indexOf(partner);
    render(root);
    toast(`Straight into ${partner.name} — no rest`, 'ok', 2600);
    renderDock();
    return;
  }

  if (store.settings.restTimer && remaining > 0) showRestTimer(x.rest, document.getElementById('dock'), U.copy.rest);
  // The night's last set has nothing to rest FOR: retire any live pill (and
  // its wake lock + badge) instead of letting it flip to overtime and nag
  // beside the finish bar about a set that doesn't exist.
  else if (remaining === 0) hideRestTimer();
  // Finishing this lift isn't "objective done" while its superset partner is
  // still mid-round — the jump above owns that hand-off.
  const pairStillOwes = !!partner && partner.sets.some((q) => !q.done && !q.skipped);
  if (finishedObjective && remaining > 0 && !pairStillOwes) {
    if (!s.pr) sfx('objDone');
    flashCard(`${U.copy.objDone}!`, x.name, () => {
      focusIdx = defaultFocus(store.draft);
      // The flash lands ~1s later — if the user already switched tabs, update
      // state only; rendering here would stomp the other view's world.
      if (!root.classList.contains('active')) return;
      render(root);
    });
  } else if (partner && pairStillOwes && remaining > 0) {
    // A round just closed and the pair continues (resting now) — return focus to
    // the pair's first lift so the next round leads with it, not the one you
    // happened to finish on.
    const lead = store.draft.exercises.find((e) => e.superset === x.superset && e.sets.some((q) => !q.done && !q.skipped));
    if (lead) { focusIdx = store.draft.exercises.indexOf(lead); render(root); }
  }
  renderDock();
}

function unlogSet(x, s) {
  // Snapshot the recomputed flags BEFORE clearing: weight/reps survive an
  // un-log anyway, but pr/warn state is engine output worth an explicit undo.
  const snap = { done: s.done, pr: s.pr, repPr: s.repPr, warn: s.warn, warnDismissed: s.warnDismissed };
  s.done = false; s.pr = false; s.repPr = false; s.warn = null;
  store.saveDraft(store.draft);
  toast('Set un-logged', 'ok', 5000, {
    action: {
      label: 'UNDO',
      fn() {
        if (s.done) return; // already re-logged by hand — don't stomp fresh state
        // The draft can be gone (or rebuilt) by the time UNDO lands — finish,
        // session switch, start-fresh. `s` would then be a dead object: bail
        // unless it still lives in the CURRENT draft, or saveDraft persists
        // the wrong thing (including null) while claiming a restore.
        if (!store.draft?.exercises?.some((ex) => ex.sets.includes(s))) return;
        Object.assign(s, snap);
        store.saveDraft(store.draft);
        haptic(8);
        sfx('log');
        render(root);
        renderDock();
      },
    },
  });
  haptic(8);
  sfx('tap');
  render(root);
  renderDock();
}

// ——— Sheets ———

// One exercise, everything about it: tonight's target for every set, why,
// what you did last time on this day AND on any other day it appears, your
// own note, then the form guide. Reachable from the exercise name on the
// card and from any row of the whole-night preview.
export function howtoSheet(exId) {
  // The LIVE plan: lifts the trainer added through program.json carry their
  // own howto. Reading plan.json here showed "No field guide for this one."
  // on neck flexion on 27 Nov and 5 Dec.
  const meta = store.livePlan()?.exercises?.[exId];
  const ex = store.draft?.exercises.find((x) => x.id === exId);
  const name = meta?.name ?? ex?.name ?? exId;
  const as = asOf(exId);
  const coachReps = ex?.basis === 'coach' ? [...new Set(ex.sets.map((q) => q.rxReps).filter((r) => r != null))] : [];
  const range = ex ? (coachReps.length ? coachReps.join('/') : ex.repMin === ex.repMax ? `${ex.repMin}` : `${ex.repMin}–${ex.repMax}`) : null;
  const unit = repLabel(ex?.repUnit);
  const wu = unitOf(exId);
  openSheet(`
    <h2>${esc(as || name)}</h2>
    ${as ? `<div class="sub">Your swap for ${esc(name)}${gymName() ? ` at ${esc(gymName())}` : ''} — the guide below is for the program's lift</div>` : ''}
    ${ex ? `
    <div class="sub">Tonight — ${ex.sets.length} × ${range} ${unit}</div>
    <div class="card ex-tonight">
      <div class="set-plan">
        ${ex.sets.map((s) => {
          const w = s.weight ?? s.rxWeight; // the live number, same as the card's strip
          const txt = w == null ? '—' : (w === 0 ? 'BW' : fmtWU(w, wu));
          return `<span class="sp-set${s.done ? ' done' : ''}"><b class="num">${txt}</b><i>×${s.reps}${repShort(ex.repUnit)}</i></span>`;
        }).join('')}
      </div>
      <div class="basis-line" style="margin:6px 0 0">${BASIS[ex.basis]?.({ ...ex, unit: wu }) ?? ''}</div>
    </div>` : ''}
    ${ex?.prev ? `<div class="sub">${esc(ex.prev.day)} · ${fmtDate(ex.prev.date)}${ex.prev.tag ? ` · ${esc(ex.prev.tag)}` : ''}${ex.prev.gym ? ` · @ ${esc(ex.prev.gym)}` : ''} — <span class="num">${esc(setsLine(ex.prev.sets, wu, ex.repUnit))}</span></div>` : ''}
    ${ex?.other ? `<div class="sub">${esc(ex.other.day)} · ${fmtDate(ex.other.date)}${ex.other.tag ? ` · ${esc(ex.other.tag)}` : ''}${ex.other.gym ? ` · @ ${esc(ex.other.gym)}` : ''} — <span class="num">${esc(setsLine(ex.other.sets, wu, ex.repUnit))}</span></div>` : ''}
    ${ex?.prevNote ? `<div class="sub" style="font-style:italic">${noteReceipt(ex.prevNote.date)} — the text is in the Atlas entry</div>` : ''}
    ${meta?.howto
      ? `<div class="howto">${meta.howto.map((p) => `<p>${esc(p)}</p>`).join('')}</div>`
      : `<div class="howto"><p>No field guide for this one.</p></div>`}
    <button class="btn quiet" id="ht-close" style="margin-top:12px">Close</button>`, {
    onOpen(sheet, close) { $('#ht-close', sheet).addEventListener('click', close); },
  });
}

// Every active notice, in full plain-English sentences — the bar on the world
// screen shows only the loudest one, this is where the rest live. Three
// blocks, not a flat list: the decision waiting on him comes first WITH the
// actual changes named and a real button ("2 changes waiting" with the
// changes invisible — and a tap-to-decide row that .notice-full's
// pointer-events:none made untappable — sent him hunting), then this
// morning's trainer notes under ONE header instead of a "Trainer:" stamp on
// every row, then the app's own notices.
function noticesSheet(list) {
  if (!list.length) return;
  const prog = list.find((n) => n.k === 'program');
  const trainer = list.filter((n) => n !== prog && n.who === 'trainer');
  const rest = list.filter((n) => n !== prog && n.who !== 'trainer');
  const row = (n) => `<div class="opt notice-full">${esc(n.txt)}</div>`;
  openSheet(`
    <h2>Tonight’s briefing</h2>
    <div class="sub">${list.length === 1 ? 'One thing to know' : `${list.length} things to know`}</div>
    ${prog ? `
    <div class="brief-props">
      <div class="bp-head">Your trainer changed the program</div>
      ${prog.changes.slice(0, 6).map((c) => `<div class="bp-line">${changeLine(c)}</div>`).join('')}
      ${prog.changes.length > 6 ? `<div class="bp-line">…and ${prog.changes.length - 6} more</div>` : ''}
      <button class="btn primary" id="nt-program">Read why</button>
    </div>` : ''}
    ${trainer.length ? `
    <div class="sub" style="margin:${prog ? 14 : 0}px 0 6px">From this morning’s trainer review</div>
    <div class="opt-list">${trainer.map(row).join('')}</div>` : ''}
    ${rest.length ? `
    ${trainer.length || prog ? `<div class="sub" style="margin:14px 0 6px">Also tonight</div>` : ''}
    <div class="opt-list">${rest.map(row).join('')}</div>` : ''}
    <button class="btn quiet" id="nt-close" style="margin-top:10px">Close</button>`, {
    onOpen(sheet, close) {
      $('#nt-close', sheet).addEventListener('click', close);
      // The one notice in here that has somewhere to go still goes there.
      $('#nt-program', sheet)?.addEventListener('click', () => { close(); setTimeout(openProgramSheet, 120); });
    },
  });
}

function briefingSheet() {
  const d = store.draft;
  openSheet(`
    <h2>Tonight’s program</h2>
    <div class="sub">${d.exercises.length} acts · every target weight below</div>
    <div class="opt-list">
      ${d.exercises.map((e, i) => {
        const dn = e.sets.filter((s) => s.done).length;
        const done = dn === e.sets.length;
        return `<button class="opt ${i === focusIdx ? 'selected' : ''}" data-oi="${i}">
          <span class="opt-main">${esc(asOf(e.id) || e.name)}<span class="opt-sets num">${esc(fmtSetLine(e.sets, { repUnit: e.repUnit, bodyweight: !e.sets.some((s) => s.weight), unit: unitOf(e.id) }))}</span></span>
          <span class="hint num${done ? ' ok' : ''}">${dn}/${e.sets.length}</span>
        </button>`;
      }).join('')}
    </div>
    <button class="btn quiet" id="brief-card" style="margin-top:8px">See the whole card</button>
    <button class="btn quiet" id="brief-add" style="margin-top:8px">+ Sneak one in</button>
    <div class="sub" style="margin:14px 0 6px">Tonight’s kit</div>
    <div class="opt-list">
      <button class="opt" id="chip-bw">Bodyweight<span class="hint num">${d.bodyweight ? `${fmtW(d.bodyweight)} lb` : 'log it'}</span></button>
      <button class="opt" id="chip-notes">Field notes<span class="hint">${d.notes ? '●' : '+'}</span></button>
      <button class="opt" id="chip-cardio">Conditioning<span class="hint">${conditioningToday() ? '● logged today' : '+ log'}</span></button>
      <button class="opt" id="switch-session">Swap the day<span class="hint">${esc(store.livePlan().sessions[d.session_type]?.name ?? store.plan?.sessions?.[d.session_type]?.name ?? d.session_type)}</span></button>
      <button class="opt" id="chip-gym">Gym<span class="hint">${gymName() ? esc(gymName()) : 'not set'}</span></button>
    </div>
    <div class="sub" style="margin:14px 0 6px">Who set tonight’s numbers</div>
    <div class="opt-list">${(() => {
      // Counted from the draft the app actually built — a lift is "trainer"
      // only if its prescription came out of the coach branch. Nothing here
      // is taken on the packet's word.
      const c = store.coach;
      const fresh = !!c && engine.coachFresh(store.history, c, d.date)
        && (!c.session_expected || c.session_expected === d.session_type);
      const setAside = coachSetAside(store.livePlan(), c, engine.phaseForDate(store.livePlan(), d.date, store.settings.phaseOverride));
      const p = provenance(d.exercises.map((x) => ({ basis: x.basis, name: x.name })), c, fresh, setAside);
      // ONE line, not an essay. The full trainer brief used to be dumped here
      // whole — several hundred words in a sheet you open to check a weight.
      // It lives one tap away instead.
      if (p.setAside) return `<div class="opt notice-full">${setAsideText(p.setAside, p.date)}</div>`;
      const src = p.automatic
        ? `the daily review of ${esc(fmtDate(p.date))}`
        : `a review written by hand on ${esc(fmtDate(p.date))}`;
      const head = p.trainer.length
        ? `<b>${p.trainer.length} of ${p.total}</b> lifts set by ${src}.`
        : `No trainer review is driving tonight — all ${p.total} lifts come from the standing rules.`;
      const rest = p.rules.length ? ` Standing rules: ${esc(p.rules.map((r) => r.name).join(', '))}.` : '';
      return `<div class="opt notice-full">${head}${rest}</div>
        ${fresh && c?.brief ? `<button class="btn quiet" id="brief-read" style="margin-top:8px">Read tonight’s brief</button>` : ''}`;
    })()}</div>`, {
    onOpen(sheet, close) {
      sheet.addEventListener('click', (e) => {
        const opt = e.target.closest('.opt[data-oi]');
        if (opt) { close(); const t = Number(opt.dataset.oi); navDir = t >= focusIdx ? 'next' : 'prev'; focusIdx = t; render(root); }
      });
      $('#brief-card', sheet).addEventListener('click', () => { close(); setTimeout(() => previewSheet(d.session_type, { when: 'tonight' }), 120); });
      $('#brief-read', sheet)?.addEventListener('click', () => {
        close();
        setTimeout(() => openSheet(`
          <h2>Tonight’s brief</h2>
          <div class="sub">${esc(store.coach?.reviewer ?? 'Your trainers')} · ${esc(fmtDate(store.coach?.date))}</div>
          <div class="card"><div class="pv-why">${esc(store.coach?.brief ?? '')}</div></div>
          ${coachExtras(store.coach)}
          <button class="btn quiet" id="tb-close" style="margin-top:12px">Close</button>`, {
          onOpen(s2, c2) { $('#tb-close', s2).addEventListener('click', c2); },
        }), 120);
      });
      $('#brief-add', sheet).addEventListener('click', () => { close(); addExerciseSheet(); });
      $('#chip-bw', sheet).addEventListener('click', () => { close(); bodyweightSheet(); });
      $('#chip-notes', sheet).addEventListener('click', () => { close(); notesSheet(); });
      $('#chip-cardio', sheet).addEventListener('click', () => { close(); conditioningSheet(); });
      $('#switch-session', sheet).addEventListener('click', () => { close(); switchSheet(); });
      $('#chip-gym', sheet).addEventListener('click', () => { close(); gymSheet(); });
    },
  });
}

// ——— The gym ———
// He switches gyms often. The gym is a name he types once; everything the
// app learns about a machine (kg or lb, what stands in for a lift) is filed
// under that name and comes back the next time he picks it. Nothing here
// changes a prescribed number — it changes how the number is shown and what
// the slot is called.
export function gymSheet() {
  const cur = gymName();
  const known = Object.keys(store.settings.gyms ?? {}).filter(Boolean).sort();
  openSheet(`
    <h2>Which gym?</h2>
    <div class="sub">Each gym remembers its own machines — kg or lb, and what you do in place of a lift</div>
    ${known.length ? `<div class="opt-list">${known.map((g) => {
      const facts = Object.keys(store.gymProfile(g)).length;
      return `<button class="opt${g === cur ? ' selected' : ''}" data-g="${esc(g)}">${esc(g)}<span class="hint">${facts ? `${facts} machine${facts === 1 ? '' : 's'} known` : 'nothing known yet'}</span></button>`;
    }).join('')}</div>` : ''}
    <div class="card" style="margin-top:${known.length ? 10 : 0}px"><div class="field"><label>${known.length ? 'Or a new gym' : 'Name the gym'}</label><input id="gym-in" placeholder="e.g. Equinox Bryant Park" autocapitalize="words"></div></div>
    <div class="row-btns">
      ${cur ? `<button class="btn quiet" id="gym-clear">No gym tonight</button>` : ''}
      <button class="btn primary" id="gym-save">Use this gym</button>
    </div>`, {
    onOpen(sheet, close) {
      const pick = (g) => {
        store.setGym(g);
        haptic(10); sfx('objDone');
        close(); render(root);
        toast(g ? `Lifting at ${g} — its machines’ units and swaps are on` : 'No gym set — units and swaps go back to the defaults', 'ok', 2800);
      };
      sheet.addEventListener('click', (e) => {
        const b = e.target.closest('.opt[data-g]');
        if (b) pick(b.dataset.g);
      });
      $('#gym-save', sheet).addEventListener('click', () => {
        const v = $('#gym-in', sheet).value.trim();
        if (!v) return toast('Type the gym’s name', 'bad');
        pick(v);
      });
      $('#gym-clear', sheet)?.addEventListener('click', () => pick(''));
    },
  });
}

function switchSheet() {
  const nextType = engine.nextSession(store.livePlan(), store.history, { override: store.settings.dayOverride, coach: store.coach, today: todayStr() });
  const dirty = store.draft?.exercises.some((x) => x.sets.some((s) => s.done));
  const lastByType = {};
  for (const e of store.history) lastByType[e.session_type] = e.date;
  optionSheet({
    title: 'Pick a universe',
    // every day the program defines, rotation first (a trainer's off-rotation day included)
    options: (() => { const lp = store.livePlan(); return [...lp.rotation, ...Object.keys(lp.sessions).filter((t) => !lp.rotation.includes(t))]; })().map((t) => ({
      label: `${store.livePlan().sessions[t].name} — ${universeOf(t)?.name}`,
      hint: t === nextType ? 'Next up' : lastByType[t] ? `Last ${fmtDate(lastByType[t])}` : '',
      selected: t === store.draft?.session_type,
      value: t,
    })),
    onPick(opt) {
      if (opt.value === store.draft?.session_type) return;
      if (dirty) {
        confirmSheet({
          title: 'Leave this universe?',
          body: `Switching to ${esc(store.livePlan().sessions[opt.value].name)} drops tonight’s logged sets.`,
          confirmLabel: 'Switch', danger: true,
          onConfirm: () => switchSession(opt.value),
        });
      } else switchSession(opt.value);
    },
  });
}

function bodyweightSheet() {
  const last = lastBodyweight(store.history, store.days)?.lb;
  numpadSheet({
    title: 'Bodyweight',
    sub: `Tonight’s weight, optional — morning weigh-ins live on Mission Control${last ? ` · last ${fmtW(last)} lb` : ''}`,
    value: store.draft.bodyweight ?? last ?? 215,
    unit: 'lb', step: 0.5, decimals: true, max: 400,
    onConfirm(v) { store.draft.bodyweight = v || null; store.saveDraft(store.draft); render(root); },
  });
}

function notesSheet() {
  openSheet(`
    <h2>Field notes</h2>
    <div class="sub">The whole night — your trainers read this in the next daily review</div>
    <div class="card"><div class="field"><textarea id="notes-in" placeholder="How did tonight go overall? Sleep, energy, gym — anything worth knowing at the next program revision.">${esc(store.draft.notes)}</textarea></div></div>
    <button class="btn primary" id="notes-save">Save</button>`, {
    onOpen(sheet, close) {
      $('#notes-save', sheet).addEventListener('click', () => {
        store.draft.notes = $('#notes-in', sheet).value.trim();
        store.saveDraft(store.draft);
        close(); render(root);
      });
    },
  });
}

// Per-exercise note. Rides into the saved record as exercises[].note and
// resurfaces on this exercise's card the next time it comes up. No human
// reads these day-to-day — the copy must never claim otherwise.
function exerciseNoteSheet(idx) {
  const x = store.draft?.exercises[idx];
  if (!x) return;
  openSheet(`
    <h2>Note · ${esc(x.name)}</h2>
    <div class="sub">Your trainers read it in the next daily review; this card then says which review picked it up</div>
    <div class="card">
      <div class="field"><label>Doing something else here tonight?</label>
        <input id="exn-as" placeholder="e.g. Barbell, or One-arm dumbbell row" value="${esc(asOf(x.id) || '')}" autocapitalize="sentences">
        <label class="check-row"><input type="checkbox" id="exn-keep" ${typeof x.asTonight !== 'string' && standingAs(x.id) ? 'checked' : ''}> Keep this swap${gymName() ? ` at ${esc(gymName())}` : ''} from now on</label>
        <div class="field-hint">Unticked, it is for tonight only: next time the card shows ${esc(x.name)} with its own weights. Blank = the program's lift.</div>
      </div>
      <div class="field"><label>Note for tonight</label>
        <textarea id="exn-in" placeholder="How did it feel? Form cues, a tweak or pain, machine seat setting, reps in reserve, energy — anything worth remembering next time.">${esc(x.logNote || '')}</textarea>
      </div>
    </div>
    <div class="row-btns">
      ${x.logNote ? `<button class="btn quiet" id="exn-clear">Clear note</button>` : ''}
      <button class="btn primary" id="exn-save">Save</button>
    </div>`, {
    onOpen(sheet, close) {
      $('#exn-save', sheet).addEventListener('click', () => {
        const v = $('#exn-in', sheet).value.trim();
        const as = $('#exn-as', sheet).value.trim();
        const keep = $('#exn-keep', sheet).checked;
        const asWas = asOf(x.id) || '';
        const standing = standingAs(x.id) || '';
        const ex = store.draft.exercises[idx];
        ex.logNote = v || null;
        if (keep) delete ex.asTonight;
        else if (as || standing) ex.asTonight = as; // '' over a standing swap = the program's lift tonight
        else delete ex.asTonight;
        store.saveDraft(store.draft);
        if (keep && as !== standing) store.setGymFact(x.id, { as: as || null });
        if (!keep && standing) store.setGymFact(x.id, { as: null });
        close(); render(root);
        const bits = [];
        if (keep && as && as !== standing) bits.push(`this slot is “${as}”${gymName() ? ` at ${gymName()}` : ''} from now on`);
        else if (!keep && as && as !== asWas) bits.push(`“${as}” tonight only — next time it's ${x.name} again`);
        else if (!as && asWas) bits.push(`back to ${x.name}`);
        if (!keep && standing && as) bits.push('the standing swap is ended');
        if (v) bits.push('note saved — your trainers read it in the next daily review');
        if (bits.length) toast(bits.join(' · '), 'ok', 3200);
      });
      $('#exn-clear', sheet)?.addEventListener('click', () => {
        store.draft.exercises[idx].logNote = null;
        store.saveDraft(store.draft);
        close(); render(root);
      });
    },
  });
}

// ——— Conditioning: a separate cardio session, logged alongside the lift and
// fenced off from all lifting progression (engine skips entries flagged
// supplemental). Its own history record, so it never overwrites the day's lift.
const CARDIO_MODES = ['Run', 'Bike', 'Row', 'Incline walk', 'Stair', 'Elliptical', 'Swim', 'Other'];
const CARDIO_EFFORT = ['Easy', 'Moderate', 'Hard'];

export function conditioningToday() {
  const t = todayStr();
  return store.history.find((e) => e.supplemental && e.date === t && e.conditioning) || null;
}

// Every cardio session logged today, oldest first. Each has its own file
// (…-cardio.json, …-cardio-2.json, …), so a second session never replaces
// the first (2026-12-08: a morning walk and an evening bike are two).
function conditioningsToday() {
  const t = todayStr();
  return store.history.filter((e) => e.supplemental && e.date === t && e.conditioning)
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

// Opens on a NEW session; today's earlier ones are listed at the top, one tap
// to edit any of them.
export function conditioningSheet(edit = null) {
  const today = todayStr();
  const prior = edit;
  const others = conditioningsToday().filter((e) => e !== edit);
  const freeType = () => {
    const taken = new Set(store.history.filter((e) => e.date === today).map((e) => e.session_type));
    for (let i = 1; ; i++) { const t = i === 1 ? 'cardio' : `cardio-${i}`; if (!taken.has(t)) return t; }
  };
  let modality = prior?.conditioning.modality ?? 'Run';
  let mins = prior?.conditioning.mins ?? 25;
  let effort = prior?.conditioning.intensity ?? 'Easy';
  openSheet(`
    <h2>${prior ? 'Edit cardio session' : 'Log cardio'}</h2>
    <div class="sub">${prior ? 'Changes this session only' : 'A new session — kept off your lifting numbers'}</div>
    ${others.length ? `<div class="pick-row" id="cx-others">${others.map((e, i) => `<button class="pick" data-i="${i}">✎ ${esc(e.conditioning.modality)} · ${e.conditioning.mins} min</button>`).join('')}</div>` : ''}
    <div class="card">
      <div class="field"><label>Type</label>
        <div class="pick-row" id="cx-mode">${CARDIO_MODES.map((m) => `<button class="pick${m === modality ? ' sel' : ''}" data-m="${esc(m)}">${esc(m)}</button>`).join('')}</div>
      </div>
      <div class="field"><label>Minutes</label>
        <div style="display:flex;align-items:center;gap:16px">
          <button class="np-step" id="cx-minus5" aria-label="5 minutes less">−5</button>
          <button class="np-step" id="cx-minus" aria-label="1 minute less">−1</button>
          <span class="num" id="cx-mins" style="font-size:22px;min-width:44px;text-align:center">${mins}</span>
          <button class="np-step" id="cx-plus" aria-label="1 minute more">+1</button>
          <button class="np-step" id="cx-plus5" aria-label="5 minutes more">+5</button>
        </div>
      </div>
      <div class="field"><label>Effort</label>
        <div class="pick-row" id="cx-int">${CARDIO_EFFORT.map((v) => `<button class="pick${v === effort ? ' sel' : ''}" data-v="${esc(v)}">${esc(v)}</button>`).join('')}</div>
      </div>
      <div class="field"><label>Note</label><textarea id="cx-note" placeholder="Optional — how it felt, distance, avg HR…">${esc(prior?.conditioning.note ?? '')}</textarea></div>
    </div>
    <button class="btn primary" id="cx-save">${prior ? 'Update session' : 'Log it'}</button>`, {
    onOpen(sheet, close) {
      $('#cx-others', sheet)?.addEventListener('click', (e) => {
        const btn = e.target.closest('.pick'); if (!btn) return;
        close(); conditioningSheet(others[Number(btn.dataset.i)]);
      });
      $('#cx-mode', sheet).addEventListener('click', (e) => {
        const b = e.target.closest('.pick'); if (!b) return;
        modality = b.dataset.m; haptic(4);
        sheet.querySelectorAll('#cx-mode .pick').forEach((x) => x.classList.toggle('sel', x === b));
      });
      $('#cx-int', sheet).addEventListener('click', (e) => {
        const b = e.target.closest('.pick'); if (!b) return;
        effort = b.dataset.v; haptic(4);
        sheet.querySelectorAll('#cx-int .pick').forEach((x) => x.classList.toggle('sel', x === b));
      });
      // any whole minute from 1 to 300 (a prescribed 12 or 32 minutes logs as itself)
      const by = (d) => () => { mins = Math.min(300, Math.max(1, mins + d)); $('#cx-mins', sheet).textContent = mins; haptic(4); };
      $('#cx-minus5', sheet).addEventListener('click', by(-5));
      $('#cx-minus', sheet).addEventListener('click', by(-1));
      $('#cx-plus', sheet).addEventListener('click', by(1));
      $('#cx-plus5', sheet).addEventListener('click', by(5));
      $('#cx-save', sheet).addEventListener('click', () => {
        const note = $('#cx-note', sheet).value.trim();
        const entry = {
          date: prior?.date ?? today, session_type: prior?.session_type ?? freeType(), supplemental: true, exercises: [],
          conditioning: { modality, mins, intensity: effort, ...(note ? { note } : {}) },
          startedAt: prior?.startedAt ?? Date.now(),
        };
        store.upsertEntry(entry); // its own path (…-cardio.json) — never clobbers the lift
        haptic(10); sfx('objDone');
        close();
        toast(`Conditioning logged — ${mins} min ${modality.toLowerCase()} · kept off your lifting numbers`, 'ok', 3000);
      });
    },
  });
}

function addExerciseSheet() {
  let sets = 3;
  openSheet(`
    <h2>Sneak one in</h2>
    <div class="sub">Tonight only</div>
    <div class="card">
      <div class="field"><label>Name</label><input id="ax-name" placeholder="e.g. Preacher Curl"></div>
      <div class="field"><label>Sets</label>
        <div style="display:flex;align-items:center;gap:16px">
          <button class="np-step" id="ax-minus">−</button>
          <span class="num" id="ax-sets" style="font-size:22px;min-width:28px;text-align:center">3</span>
          <button class="np-step" id="ax-plus">+</button>
        </div>
      </div>
    </div>
    <button class="btn primary" id="ax-add">Add</button>`, {
    onOpen(sheet, close) {
      $('#ax-minus', sheet).addEventListener('click', () => { sets = Math.max(1, sets - 1); $('#ax-sets', sheet).textContent = sets; });
      $('#ax-plus', sheet).addEventListener('click', () => { sets = Math.min(6, sets + 1); $('#ax-sets', sheet).textContent = sets; });
      $('#ax-add', sheet).addEventListener('click', () => {
        const name = $('#ax-name', sheet).value.trim();
        if (!name) return toast('Give it a name', 'bad');
        const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        // A "sneak one in" lift you've done before is NOT new: consult the log
        // the same way buildDraft does, so the card shows your last numbers
        // instead of claiming this is the first time you've ever logged it.
        const past = engine.lastPerformanceAnywhere(store.history, id);
        const prev = past ? {
          date: past.entry.date,
          day: store.livePlan()?.sessions[past.entry.session_type]?.name ?? store.plan?.sessions?.[past.entry.session_type]?.name ?? past.entry.session_type,
          sets: engine.performedOrder(past.ex.sets),
          gym: past.entry.gym ?? null,
          as: past.ex.as && !engine.sameLiftName(past.ex.as, past.ex.name) ? past.ex.as : null,
          tag: (store.livePlan().phases.find((p) => p.id === past.entry.phase) ?? store.plan.phases.find((p) => p.id === past.entry.phase))?.type === 'deload' ? 'deload' : null,
        } : null;
        const top = past ? engine.topSet(past.ex.sets) : null;
        store.draft.exercises.push({
          id, name, adhoc: true, repMin: 8, repMax: 12, rest: 90,
          basis: past ? 'repeat' : 'verify',
          note: past ? null : 'Added tonight — set the weight you use',
          prevTop: top?.weight ?? null, logNote: null, bump: 0, stalled: false,
          inc: engine.increment(store.livePlan(), id) || 5,
          prev, other: null, srcDate: past?.entry.date ?? null,
          sets: Array.from({ length: sets }, () => ({
            weight: top?.weight ?? null, reps: top?.reps ?? 10, done: false,
          })),
        });
        store.saveDraft(store.draft);
        close();
        focusIdx = store.draft.exercises.length - 1;
        render(root);
      });
    },
  });
}

// ——— Dock ———

export function renderDock() {
  const dock = document.getElementById('dock');
  let bar = document.getElementById('finish-bar');
  const d = store.draft;
  const done = d?.exercises.reduce((n, x) => n + x.sets.filter((s) => s.done).length, 0) ?? 0;
  const total = d?.exercises.reduce((n, x) => n + x.sets.filter((s) => !s.skipped).length, 0) ?? 0;
  if (!d || done === 0 || !store.plan) { bar?.remove(); return; }
  const U = universeOf(d.session_type);
  const pct = Math.max(2.5, (done / Math.max(1, total)) * 100).toFixed(1);
  if (bar) {
    // update in place so the fill visibly glides — rebuilding the node
    // every set killed the width transition
    const n = bar.querySelector('.xp-head .num');
    const txt = `${done}/${total}`;
    if (n.textContent !== txt) {
      n.textContent = txt;
      // the tally pops when it changes — a banked set visibly lands in the bar
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        n.animate(
          [{ transform: 'scale(1.5)', color: 'var(--acc)' }, { transform: 'scale(1)' }],
          { duration: 250, easing: 'cubic-bezier(.34,1.56,.64,1)' },
        );
      }
    }
    bar.querySelector('.xp-track i').style.width = `${pct}%`;
    bar.querySelector('#finish-btn').textContent = U.copy.finish;
    return;
  }
  bar = document.createElement('div');
  bar.id = 'finish-bar';
  bar.className = 'finish-bar';
  dock.appendChild(bar);
  // the first banked set of the night deserves an audible arrival — but only
  // mid-session (userActivation), never on a cold boot resuming an old draft
  if (navigator.userActivation?.isActive) sfx('nav');
  bar.innerHTML = `
    <span class="xp">
      <span class="xp-head"><span>Tonight</span><span class="num">${done}/${total}</span></span>
      <span class="xp-track"><i style="width:${pct}%"></i></span>
    </span>
    <button class="btn primary" id="finish-btn">${esc(U.copy.finish)}</button>`;
  bar.querySelector('#finish-btn').addEventListener('click', finishSheet);
}

// THE WEIGH-OUT — the last screen before tonight banks. The scale reading
// lives here, on the way out the door, because "log your bodyweight" buried
// two taps deep in the kit sheet produced one reading since January and a
// trainer note about it every morning since. Skipping is always allowed —
// an empty field banks the night exactly as before.
function finishSheet() {
  const d = store.draft;
  if (!d) return;
  const U = universeOf(d.session_type);
  const dn = d.exercises.reduce((n, x) => n + x.sets.filter((s) => s.done).length, 0);
  const tt = d.exercises.reduce((n, x) => n + x.sets.filter((s) => !s.skipped).length, 0);
  // his newest bodyweight of either kind (a morning weigh-in or a gym night)
  const lb0 = lastBodyweight(store.history, store.days);
  const lastBw = lb0 ? { bodyweight: lb0.lb, date: lb0.date, when: lb0.when } : null;
  openSheet(`
    <h2>${esc(U.copy.finish)}</h2>
    <div class="sub">${dn} of ${tt} sets logged${dn < tt ? ' — unlogged sets are dropped from the record' : ''}</div>
    <div class="card">
      <div class="field">
        <label>Bodyweight tonight (lb)</label>
        <input id="fs-bw" type="text" inputmode="decimal" autocomplete="off"
          placeholder="${lastBw ? `last: ${fmtW(lastBw.bodyweight)}` : 'step on the scale'}"
          value="${d.bodyweight != null ? fmtW(d.bodyweight) : ''}">
      </div>
    </div>
    <div class="basis-line" style="margin:2px 2px 0">${lastBw
      ? `Your last reading is <b>${fmtW(lastBw.bodyweight)} lb</b> from ${fmtDate(lastBw.date)}${lastBw.when === 'morning' ? ' (morning weigh-in)' : ''}. Leave it blank and tonight still banks.`
      : 'No reading on record. Leave it blank and tonight still banks.'}</div>
    <!-- Keep lifting comes FIRST: it lands where the dock's finish button
         was, so a second tap in the same place keeps the night open instead
         of banking it. The way out is the one that takes a fresh aim. -->
    <button class="btn quiet" id="fs-back" style="margin-top:12px">Keep lifting</button>
    <button class="btn primary" id="fs-go" style="margin-top:8px">${esc(U.copy.finish)}</button>`, {
    onOpen(sheet, close) {
      $('#fs-back', sheet).addEventListener('click', close);
      $('#fs-go', sheet).addEventListener('click', () => {
        const raw = $('#fs-bw', sheet).value.trim();
        if (raw === '') {
          // blank means "not tonight" — it never erases a number he already
          // logged through the kit sheet earlier in the session
        } else {
          const v = Number(raw.replace(/[^\d.]/g, ''));
          if (!Number.isFinite(v) || v < 60 || v > 500) {
            toast('That doesn’t read like a bodyweight in lb', 'bad');
            return;
          }
          store.draft.bodyweight = Math.round(v * 10) / 10;
          store.saveDraft(store.draft);
        }
        close();
        finishSession();
      });
    },
  });
}

export function clearDock() {
  document.getElementById('finish-bar')?.remove();
}

function finishSession() {
  const d = store.draft;
  const U = universeOf(d.session_type);
  const W = worldDef(d.session_type, d.world);
  const gym = gymName();
  const exercises = d.exercises
    .map((x) => {
      const unit = unitOf(x.id);
      const as = asOf(x.id);
      return {
        id: x.id, name: x.name,
        // What he did in the slot, when it wasn't the program's lift, and the
        // unit the machine read in — `weight` stays lb for every reader, the
        // kg figure rides beside it so a human reading the file sees the dial.
        ...(as ? { as } : {}),
        // a swap he chose to KEEP at this gym, so the trainer's printout can
        // tell the next card will show it (a tonight-only swap will not)
        ...(as && typeof x.asTonight !== 'string' ? { as_kept: true } : {}),
        ...(unit === 'kg' ? { unit: 'kg' } : {}),
        // what the rep numbers count when not reps (sec, min, m, yd), so the
        // log, the tonnage and the trainer never read 40 m as 40 reps
        ...(x.repUnit ? { repUnit: x.repUnit } : {}),
        sets: x.sets.filter((s) => s.done).map((s) => ({
          weight: s.weight ?? 0, reps: s.reps,
          ...(unit === 'kg' && s.weight > 0 ? { kg: Math.round(engine.toKg(s.weight) * 100) / 100 } : {}),
          ...(s.at ? { at: s.at } : {}), ...(s.restEndedAt ? { restEndedAt: s.restEndedAt } : {}),
        })),
        ...(x.logNote && x.logNote.trim() ? { note: x.logNote.trim() } : {}),
      };
    })
    // Keep a lift that carries EITHER performance or a note. Dropping
    // note-only acts deleted "left shoulder tweak, skipped it" seconds after
    // the app promised the trainer would read it — precisely the note most
    // worth keeping. Every engine read gates on sets.length, so a note-only
    // entry is inert for the training math.
    .filter((x) => x.sets.length || x.note);
  // ...but a night of pure notes is still not a logged workout.
  if (!exercises.some((x) => x.sets.length)) return toast('Nothing logged yet', 'bad');

  const ats = exercises.flatMap((x) => x.sets.map((q) => q.at).filter(Boolean));
  // True wall-clock duration from the draft's birth; pre-deploy drafts fall
  // back to the first logged set. sessionMins guards stale resumed drafts.
  const startedAt = d.startedAt ?? (ats.length ? Math.min(...ats) : null);
  // A reopened night keeps the duration it was banked with: its startedAt is
  // days old, and a re-logged set stamps a fresh `at` beside the originals,
  // so a recompute here can span the reopen gap and write a multi-day mins.
  // The set span is trusted only when it still reads like a single night.
  let mins;
  if (d.reopened) {
    const span = sessionMins(null, ats);
    mins = d.origMins ?? (span && span <= 360 ? span : null);
  } else {
    mins = sessionMins(startedAt, ats);
  }

  const entry = { date: d.date, session_type: d.session_type, phase: d.phase, week: d.week, exercises };
  if (d.world) entry.world = d.world;
  if (gym) entry.gym = gym;
  if (d.bodyweight) entry.bodyweight = d.bodyweight;
  if (d.notes) entry.notes = d.notes;
  if (mins) entry.mins = mins;
  if (startedAt) entry.startedAt = startedAt;
  const path = store.entryPath(entry);
  // Read BEFORE upsertEntry banks tonight — and honestly: re-finishing a
  // reopened night REPLACES its entry (same date + session type), so that
  // night keeps its original chronological number. Only a genuinely new
  // entry grows the count.
  //
  // Counted over LIFTING nights only. store.history also holds conditioning
  // entries (supplemental: true), and counting those made the header read
  // "night 63" on his 62nd lift. He does 2-3 cardio sessions a week, so the
  // drift compounds — by the show it would have been off by dozens.
  const lifting = liftNights();
  const replaceIdx = lifting.findIndex((e) => store.entryPath(e) === path);
  const stats = {
    night: replaceIdx === -1 ? lifting.length + 1 : replaceIdx + 1,
    mins,
    sets: exercises.reduce((n, x) => n + x.sets.length, 0),
    tonnage: Math.round(exercises.reduce((n, x) => n + x.sets.reduce((m, s) => m + s.weight * s.reps, 0), 0)),
    prs: d.exercises.reduce((n, x) => n + x.sets.filter((s) => s.pr).length, 0),
    acts: exercises.filter((x) => x.sets.length).length, // note-only acts aren't acts performed
    restWork: restWorkStats(exercises), // real rest-vs-work from the work-start bell (null if untimed)
    title: U.copy.results,
    world: W ? `${W.name} · ${U.name}` : U.name,
    delivered: U.copy.delivered ?? NEUTRAL_COPY.delivered,
    path,
  };

  store.clearDraft();
  // quiet: the results ceremony owns the screen — the world rebuild waits for
  // the take-a-bow tap instead of tearing the stage mid-fanfare.
  // banked: a NEW night consumes the manual day pin (store decides which).
  store.upsertEntry(entry, { quiet: true, banked: true });
  clearDock();
  hideRestTimer();
  haptic([10, 60, 20, 60, 30]);
  sfx('finish');
  flushQueue();
  showResults(stats);
}

// Plain-English cause for a failed upload; the raw GitHub error is for repos,
// not for people standing in a gym.
function syncReason(msg = '') {
  if (/401|403|Bad credentials/i.test(msg)) return 'GitHub rejected the token';
  if (/404/.test(msg)) return 'Repo not found — check the name';
  if (/fetch|network|load failed/i.test(msg)) return 'The connection dropped mid-upload';
  return String(msg).replace(/^GitHub \d+:\s*/, '').slice(0, 80) || 'Upload hit a snag';
}

function showResults(stats) {
  document.querySelector('.results')?.remove();
  const el = document.createElement('div');
  el.className = 'results';
  el.innerHTML = `
    <div class="rs-card">
      <div class="rs-k rs-eyebrow">Night ${stats.night} — ${esc(stats.world)}</div>
      <div class="rs-n">${esc(stats.title)}</div>
      <div class="rs-grid">
        <div class="rs-stat rs-time" style="animation-delay:.12s"><b class="num">${stats.mins ?? '—'}</b><i>minutes in the world</i></div>
        <div class="rs-stat" style="animation-delay:.24s"><b class="num">${stats.sets}</b><i>${stats.sets === 1 ? 'set' : 'sets'}</i></div>
        <div class="rs-stat" style="animation-delay:.36s"><b class="num" id="rs-ton">${stats.tonnage.toLocaleString()}</b><i>lb moved</i></div>
        <div class="rs-stat" style="animation-delay:.48s"><b class="num">${stats.acts}</b><i>${stats.acts === 1 ? 'act' : 'acts'}</i></div>
        <div class="rs-stat ${stats.prs ? 'pr' : ''}" style="animation-delay:.6s"><b class="num">${stats.prs}</b><i>${stats.prs === 1 ? 'record' : 'records'}</i>${stats.prs ? '<span class="rs-star s1" aria-hidden="true">★</span><span class="rs-star s2" aria-hidden="true">★</span>' : ''}</div>
      </div>
      ${stats.restWork ? `<div class="rs-tempo" style="animation-delay:.72s">typical set <b>${esc(mmss(stats.restWork.workMed))}</b> work · <b>${esc(mmss(stats.restWork.restMed))}</b> rest <span class="rs-tempo-n">— measured over ${stats.restWork.n} ${stats.restWork.n === 1 ? 'set' : 'sets'}</span></div>` : ''}
      <button class="btn primary" id="rs-go">Take a bow</button>
      <button class="btn quiet rs-atlas" id="rs-atlas">See tonight’s star in the Atlas</button>
      <div class="rs-sync" id="rs-sync"></div>
    </div>`;
  document.body.appendChild(el);

  // CHOREOGRAPHY — the nightly climax finally outranks the arcade game-over:
  // stats stagger in (val-pop, inline delays), the tonnage number counts up
  // as its cell lands, the card bursts after the slam (gold-heavy when PRs
  // fell), and a PR night gets a second sting when the records cell pops.
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const tonEl = el.querySelector('#rs-ton');
  if (tonEl && !reduced && stats.tonnage > 0) {
    const t0 = performance.now();
    const dur = 700;
    const tick = (t) => {
      if (!el.isConnected) return; // dismissed mid-count
      const p = Math.min(1, (t - t0) / dur);
      const eased = 1 - (1 - p) ** 3;
      tonEl.textContent = Math.round(stats.tonnage * eased).toLocaleString();
      if (p < 1) requestAnimationFrame(tick);
    };
    tonEl.textContent = '0';
    setTimeout(() => requestAnimationFrame(tick), 380); // when its cell lands
  }
  setTimeout(() => {
    if (el.isConnected) burstAt(el.querySelector('.rs-card'), { pr: stats.prs > 0 });
  }, 550);
  if (stats.prs > 0) setTimeout(() => { if (el.isConnected) sfx('pr'); }, 600);

  // LIVE save confirmation: the sync line tracks the queue while the card is
  // up — uploading, then the universe's own "delivered" moment, or the plain
  // failure reason in red with a way to fix it.
  const renderSync = () => {
    const box = el.querySelector('#rs-sync');
    if (!box) return;
    if (!store.settings.token) {
      box.className = 'rs-sync';
      box.textContent = 'Saved on this phone — connect GitHub on the Mission deck to back it up';
      return;
    }
    const q = store.queue.find((it) => it.path === stats.path);
    if (!q) {
      box.className = 'rs-sync ok';
      box.textContent = `✓ ${stats.delivered}`;
      return;
    }
    if (!navigator.onLine) {
      box.className = 'rs-sync';
      box.textContent = 'Saved offline — uploads the moment the signal returns';
      return;
    }
    if (q.attempts > 0) {
      box.className = 'rs-sync bad';
      const fixable = /401|403|Bad credentials/i.test(q.lastError || '');
      box.innerHTML = `${esc(syncReason(q.lastError))} — kept safe on this phone, retrying${fixable ? ' <button class="rs-fix" id="rs-fix">Fix token</button>' : ''}`;
      return;
    }
    box.className = 'rs-sync up';
    box.textContent = 'Uploading to GitHub…';
  };
  const unsub = store.sub(renderSync);
  renderSync();

  const dismiss = () => {
    unsub();
    el.remove();
    focusIdx = null;
    render(root);
    renderDock();
  };
  el.querySelector('#rs-go').addEventListener('click', dismiss);
  // The star you just earned, one tap away: close the ceremony and drill the
  // Atlas straight into tonight's entry (app.js owns the tab switch).
  el.querySelector('#rs-atlas').addEventListener('click', () => {
    unsub();
    el.remove();
    focusIdx = null;
    window.dispatchEvent(new CustomEvent('p3:nav', { detail: { tab: 'history', entryPath: stats.path } }));
  });
  el.addEventListener('click', (e) => {
    if (e.target.closest('#rs-fix')) { dismiss(); connectSheet(); }
  });
}
