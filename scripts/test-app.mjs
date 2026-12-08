#!/usr/bin/env node
// Tests for the code most able to lose data: util, store, and sync.
// Runs in node with localStorage/fetch/navigator stubs. The two invariants
// that matter most: (1) a re-save during an in-flight upload is never lost,
// (2) queued local work is never overwritten by remote state.
import assert from 'node:assert/strict';

// ——— stubs (before any app import) ———
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
  clear: () => mem.clear(),
};
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
let fetchImpl = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
globalThis.fetch = (...args) => fetchImpl(...args);

// Seed a settings blob that PREDATES the newer fields (defaults-merge test)
localStorage.setItem('p3.settings', JSON.stringify({ owner: 'nsdub', repo: 'workout-tracker', branch: 'main', token: '' }));

const { fmtW, fmtWU, fmtWUnit, fmtSetLine, weekKey, daysBetween, sessionMins, restWorkStats, mmss } = await import('../js/util.js');
const { store } = await import('../js/store.js');
const { flushQueue, pullRemote, importSeedBundle } = await import('../js/github.js');

let n = 0;
const ok = (name, fn) => Promise.resolve().then(fn).then(() => { n++; console.log(`  ✓ ${name}`); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64');
const resJson = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj, text: async () => JSON.stringify(obj) });

// ——— util ———
await ok('weekKey crosses year boundaries per ISO', () => {
  assert.equal(weekKey('2025-12-29'), '2026-W01');
  assert.equal(weekKey('2026-01-04'), '2026-W01');
  assert.equal(weekKey('2027-01-01'), '2026-W53');
  assert.equal(weekKey('2026-07-11'), '2026-W28');
});
await ok('fmtW keeps stack fractions, trims integers, dashes null', () => {
  assert.equal(fmtW(172.5), '172.5');
  assert.equal(fmtW(185), '185');
  assert.equal(fmtW(null), '—');
});
await ok('fmtWU shows a stored lb weight in the machine’s unit, rounded like a dial', () => {
  assert.equal(fmtWU(115.743, 'kg'), '52.5');
  assert.equal(fmtWU(110.231, 'kg'), '50');
  assert.equal(fmtWU(185, 'lb'), '185');
  assert.equal(fmtWU(185), '185');            // lb is the default
  assert.equal(fmtWU(185, 'bogus'), '185');   // an unknown unit reads as lb
  assert.equal(fmtWU(null, 'kg'), '—');
  assert.equal(fmtWUnit(115.743, 'kg'), '52.5 kg');
  assert.equal(fmtWUnit(185, 'lb'), '185 lb');
  assert.equal(fmtSetLine([{ weight: 110.231, reps: 10 }, { weight: 110.231, reps: 10 }], { unit: 'kg' }), '2 × 50 × 10');
  assert.equal(fmtSetLine([{ weight: 110.231, reps: 10 }, { weight: 115.743, reps: 8 }], { unit: 'kg' }), '50×10 · 52.5×8');
  assert.equal(fmtSetLine([{ weight: 0, reps: 10 }], { repUnit: 'min', bodyweight: true }), '1 × 10 min');
  assert.equal(fmtSetLine([{ weight: 90, reps: 40 }, { weight: 90, reps: 40 }], { repUnit: 'm' }), '2 × 90 × 40 m');
  assert.equal(fmtSetLine([{ weight: 0, reps: 45 }], { repUnit: 'sec', bodyweight: true }), '1 × 45s');
});
await ok('daysBetween', () => {
  assert.equal(daysBetween('2026-07-11', '2027-03-01'), 233);
});
await ok('mmss formats seconds as M:SS', () => {
  assert.equal(mmss(0), '0:00');
  assert.equal(mmss(41), '0:41');
  assert.equal(mmss(112), '1:52');
  assert.equal(mmss(-5), '0:00'); // clamped
});
await ok('restWorkStats splits real rest vs work from the work-start bell', () => {
  const T = 1_700_000_000_000;
  // Three sets: rested to a bell, then worked. rest = bell − prev.at, work = at − bell.
  //   set0 logged at T
  //   set1: bell at T+90s (rested 90), logged at T+130s (worked 40)
  //   set2: bell at T+130+95s (rested 95), logged +38s (worked 38)
  const ex = [{ sets: [
    { weight: 100, reps: 8, at: T },
    { weight: 100, reps: 8, at: T + 130_000, restEndedAt: T + 90_000 },
    { weight: 100, reps: 8, at: T + 263_000, restEndedAt: T + 225_000 },
  ] }];
  const r = restWorkStats(ex);
  assert.equal(r.n, 2);
  assert.deepEqual([r.restMed, r.workMed], [93, 39]); // medians of {90,95}=92.5→93 and {40,38}=39
});
await ok('restWorkStats returns null when too few sets carry the bell', () => {
  const T = 1_700_000_000_000;
  // Only the first set is timed; nothing to split (needs ≥2 split intervals).
  assert.equal(restWorkStats([{ sets: [{ at: T }, { at: T + 100_000 }] }]), null);
  // A bell OUTSIDE its interval (logged before the bell) is skipped, not trusted.
  const bad = [{ sets: [
    { at: T }, { at: T + 50_000, restEndedAt: T + 90_000 }, // bell after the log → skip
    { at: T + 200_000, restEndedAt: T + 150_000 },
  ] }];
  assert.equal(restWorkStats(bad), null); // only 1 valid split left → null
});
await ok('sessionMins: the night is the set span, and startedAt is ignored', () => {
  const t0 = 1_000_000_000_000;
  // (a) THE 2026-07-30 REGRESSION. He opened Legs B at 12:23 PM and lifted
  // 4:08–4:56 PM. The card said "274 minutes in the world" for a 49-minute
  // workout, because sessionMins PREFERRED elapsed-since-draft-birth and only
  // fell back to the span above a 6-hour ceiling — and 274 < 360. The ceiling
  // was never the bug; preferring the draft's birth was. startedAt is now
  // ignored outright, so opening the card early cannot inflate the night.
  const opened = t0, first = t0 + 225 * 60000, last = t0 + 274 * 60000;
  assert.equal(sessionMins(opened, [first, last], last), 49);
  // ...and the same log with no startedAt at all must give the same answer.
  assert.equal(sessionMins(null, [first, last], last), 49);
  // (b) ≥2 set timestamps → span between first and last, with a 1-min floor
  assert.equal(sessionMins(null, [t0, t0 + 45 * 60000]), 45);
  assert.equal(sessionMins(null, [t0, t0 + 20_000]), 1);
  // (c) <2 timestamps → unknowable, whatever startedAt or the clock claim.
  // Both of these used to return a wall-clock number (1 and 62); each was a
  // duration the app could not measure and asserted as fact anyway.
  assert.equal(sessionMins(null, []), null);
  assert.equal(sessionMins(null, [t0]), null);
  assert.equal(sessionMins(t0, [], t0 + 10_000), null);
  assert.equal(sessionMins(t0, [t0 + 5000], t0 + 62 * 60000), null);
  // (d) a span wider than 6h is a resumed draft, not a night → unknown.
  // (This assertion also once expected 420 and was itself the bug.)
  assert.equal(sessionMins(t0, [t0], t0 + 7 * 3600000), null);
  assert.equal(sessionMins(t0, [t0, t0 + 25 * 3600000], t0 + 26 * 3600000), null);
});

// ——— store ———
await ok('settings defaults merge over pre-existing blobs (no crash on new fields)', () => {
  assert.equal(store.settings.seenProgramVersion, 0);
  assert.deepEqual(store.settings.gyms, {});
  assert.equal(store.settings.haptics, true);
  assert.equal(store.settings.owner, 'nsdub');
});
await ok('emit isolates throwing listeners', () => {
  let reached = false;
  const un1 = store.sub(() => { throw new Error('boom'); });
  const un2 = store.sub(() => { reached = true; });
  store.emit();
  un1(); un2();
  assert.equal(reached, true);
});
await ok('enqueue replaces by path, keeping one item per file', () => {
  store.queue = [];
  store.enqueue('data/history/x.json', { v: 1 });
  store.enqueue('data/history/x.json', { v: 2 });
  assert.equal(store.queue.length, 1);
  assert.equal(store.queue[0].content.v, 2);
});
await ok('upsertEntry inserts sorted and replaces same date+type', () => {
  store.history = [];
  store.queue = [];
  store.upsertEntry({ date: '2026-07-11', session_type: 'LegsA', exercises: [] });
  store.upsertEntry({ date: '2026-07-01', session_type: 'PushA', exercises: [] });
  store.upsertEntry({ date: '2026-07-11', session_type: 'LegsA', exercises: [{ id: 'x', name: 'x', sets: [] }] });
  assert.equal(store.history.length, 2);
  assert.equal(store.history[0].date, '2026-07-01');
  assert.equal(store.history[1].exercises.length, 1);
  assert.equal(store.entryPath(store.history[1]), 'data/history/2026-07-11-legsa.json');
});
await ok('settings defaults include dayOverride:null for blobs that predate it', () => {
  // the seeded blob at the top of this file has no dayOverride field
  assert.equal(store.settings.dayOverride, null);
});
await ok('a banked NEW lifting night consumes the day pin', () => {
  store.history = []; store.queue = [];
  store.settings.dayOverride = 'PushA';
  store.upsertEntry({ date: '2026-08-14', session_type: 'PushA', exercises: [] }, { banked: true });
  assert.equal(store.settings.dayOverride, null);
  assert.equal(JSON.parse(localStorage.getItem('p3.settings')).dayOverride, null, 'persisted, not just in memory');
  store.history = []; store.queue = [];
});
await ok('re-finishing an EXISTING night (a replace) keeps the day pin', () => {
  store.history = []; store.queue = [];
  store.upsertEntry({ date: '2026-08-03', session_type: 'PushB', exercises: [] });
  store.settings.dayOverride = 'PushA';
  store.upsertEntry({ date: '2026-08-03', session_type: 'PushB', exercises: [{ id: 'x', name: 'x', sets: [] }] }, { banked: true });
  assert.equal(store.settings.dayOverride, 'PushA', 'a reopened-night fix is not training forward');
  store.settings.dayOverride = null;
  store.history = []; store.queue = [];
});
await ok('cardio banks and non-banking writes (pull/seed) keep the day pin', () => {
  store.history = []; store.queue = [];
  store.settings.dayOverride = 'PushA';
  store.upsertEntry({ date: '2026-08-14', session_type: 'cardio', supplemental: true, exercises: [] }, { banked: true });
  assert.equal(store.settings.dayOverride, 'PushA', 'supplemental never consumes');
  store.upsertEntry({ date: '2026-08-15', session_type: 'PullA', exercises: [] }); // pull/seed shape: no banked flag
  assert.equal(store.settings.dayOverride, 'PushA', 'a write without banked never consumes');
  store.settings.dayOverride = null;
  store.history = []; store.queue = [];
});
await ok('pruneDraft drops stale clean drafts, keeps dirty ones', () => {
  store.draft = { date: '2020-01-01', exercises: [{ sets: [{ done: false }] }] };
  store.pruneDraft();
  assert.equal(store.draft, null);
  store.draft = { date: '2020-01-01', exercises: [{ sets: [{ done: true }] }] };
  store.pruneDraft();
  assert.notEqual(store.draft, null);
  store.clearDraft();
});
await ok('syncStatus reflects token/queue/attempts', () => {
  store.settings.token = '';
  assert.equal(store.syncStatus(), 'off');
  store.settings.token = 't';
  store.queue = [];
  assert.equal(store.syncStatus(), 'synced');
  store.queue = [{ path: 'p', content: {}, attempts: 0, queuedAt: 1 }];
  assert.equal(store.syncStatus(), 'pending');
  store.queue[0].attempts = 3;
  assert.equal(store.syncStatus(), 'failed');
  store.queue = [];
});
await ok('quiet upsert refreshes the sync dot only; default upsert full-renders', () => {
  store.history = []; store.queue = [];
  const events = [];
  const un = store.sub((quiet) => events.push(quiet ? 'quiet' : 'full'));
  store.upsertEntry({ date: '2026-07-08', session_type: 'LegsB', exercises: [] }, { quiet: true });
  assert.deepEqual(events, ['quiet'], 'quiet upsert: sync-dot refresh only, no full re-render');
  events.length = 0;
  store.upsertEntry({ date: '2026-07-08', session_type: 'LegsB', exercises: [] });
  assert.deepEqual(events, ['quiet', 'full'], 'default upsert keeps the full-render emit');
  un();
  store.history = []; store.queue = [];
});
await ok('upsertEntry preserves additive mins/startedAt; pruneDraft tolerates them', () => {
  store.history = []; store.queue = [];
  store.upsertEntry({ date: '2026-07-10', session_type: 'PushB', exercises: [], mins: 52, startedAt: 1234567890 });
  const kept = store.history.find((e) => e.date === '2026-07-10');
  assert.equal(kept.mins, 52);
  assert.equal(kept.startedAt, 1234567890);
  assert.equal(store.entryPath(kept), 'data/history/2026-07-10-pushb.json');
  assert.equal(store.queue[0].content.mins, 52, 'the queued upload carries the new fields');
  // a startedAt-bearing dirty draft still survives the prune
  store.draft = { date: '2020-01-01', startedAt: 123, exercises: [{ sets: [{ done: true }] }] };
  assert.equal(store.pruneDraft(), null);
  assert.notEqual(store.draft, null);
  // ...and a clean stale one is handed back for the world-pool refund
  store.draft = { date: '2020-01-01', session_type: 'PushA', world: 'w1', exercises: [{ sets: [{ done: false }] }] };
  const dropped = store.pruneDraft();
  assert.equal(dropped.world, 'w1');
  assert.equal(store.draft, null);
  store.history = []; store.queue = [];
});
await ok('saving a NEW token resets attempts/errors; unrelated saves do not', () => {
  store.queue = [{ path: 'p', content: {}, attempts: 3, lastAttemptAt: 123, lastError: 'GitHub 401: bad', queuedAt: 1 }];
  store.meta.lastError = 'GitHub 401: bad';
  store.meta.lastErrorAt = 123;
  store.settings.token = 'old';
  store.saveSettings({ haptics: false }); // unrelated toggle
  assert.equal(store.queue[0].attempts, 3);
  store.saveSettings({ token: 'old' }); // same value re-saved
  assert.equal(store.queue[0].attempts, 3);
  store.saveSettings({ token: 'fresh' }); // a real change
  assert.equal(store.queue[0].attempts, 0);
  assert.equal(store.queue[0].lastError, null);
  assert.equal(store.meta.lastError, null);
  assert.equal(store.meta.lastErrorAt, null);
  store.saveSettings({ haptics: true });
  store.queue = [];
});
await ok('corrupt localStorage shapes boot to fallbacks instead of crashing', async () => {
  localStorage.setItem('p3.history', JSON.stringify({ not: 'an array' }));
  localStorage.setItem('p3.queue', JSON.stringify('garbage'));
  localStorage.setItem('p3.settings', JSON.stringify([1, 2, 3]));
  localStorage.setItem('p3.meta', JSON.stringify(42));
  localStorage.setItem('p3.remoteIndex', JSON.stringify(null));
  localStorage.setItem('p3.draft', JSON.stringify('nope'));
  const { store: fresh } = await import('../js/store.js?shape=corrupt');
  assert.deepEqual(fresh.history, []);
  assert.deepEqual(fresh.queue, []);
  assert.equal(fresh.settings.owner, 'nsdub', 'defaults survive an array settings blob');
  assert.equal(fresh.draft, null);
  assert.equal(fresh.meta.lastSync, null);
  assert.ok(!Array.isArray(fresh.remoteIndex) && typeof fresh.remoteIndex === 'object');
  // a legitimate stored draft must NEVER be coerced away by the shape guard
  localStorage.setItem('p3.draft', JSON.stringify({ date: '2026-07-17', exercises: [] }));
  const { store: fresh2 } = await import('../js/store.js?shape=valid-draft');
  assert.equal(fresh2.draft.date, '2026-07-17');
  for (const k of ['p3.history', 'p3.queue', 'p3.settings', 'p3.meta', 'p3.remoteIndex', 'p3.draft']) localStorage.removeItem(k);
});
await ok('a failing localStorage write goes red, and the entry still makes the queue', () => {
  store.queue = [];
  store.settings.token = 't';
  store.meta.lastError = null; store.meta.lastErrorAt = null;
  store.meta.lastSync = Date.now() - 1000;
  const realSet = localStorage.setItem;
  localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  try {
    store.upsertEntry({ date: '2026-07-09', session_type: 'PullB', exercises: [] });
  } finally {
    localStorage.setItem = realSet;
  }
  assert.ok(store.meta.lastError?.includes('QuotaExceeded'), 'the failure is recorded, not swallowed');
  assert.equal(store.syncStatus(), 'failed');
  assert.ok(store.queue.some((q) => q.path === 'data/history/2026-07-09-pullb.json'),
    'enqueue-before-write: the night is still bound for GitHub');
  store.queue = []; store.history = [];
  store.meta.lastError = null; store.meta.lastErrorAt = null;
});

await ok('a failing localStorage write goes red even before a token exists', () => {
  store.queue = []; store.history = [];
  const prevToken = store.settings.token;
  store.settings.token = ''; // pre-setup install (or a cleared token)
  store.meta.lastError = null; store.meta.lastErrorAt = null; store.meta.lastSync = null;
  const realSet = localStorage.setItem;
  localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  try {
    store.upsertEntry({ date: '2026-07-10', session_type: 'PullA', exercises: [] });
  } finally {
    localStorage.setItem = realSet;
  }
  assert.equal(store.syncStatus(), 'failed', "'off' must never mask a local save failure");
  assert.ok(store.syncError()?.includes('Local save failed'), 'the drawer names the real blocker');
  store.settings.token = prevToken;
  store.queue = []; store.history = [];
  store.meta.lastError = null; store.meta.lastErrorAt = null;
});

// ——— sync: flushQueue ———
await ok('flushQueue uploads and dequeues on success', async () => {
  store.settings.token = 't';
  store.queue = [];
  store.remoteIndex = {};
  store.enqueue('data/history/a.json', { v: 1 });
  fetchImpl = async (url, opts = {}) => {
    if ((opts.method || 'GET') === 'GET') return resJson({}, 404); // no existing sha
    return resJson({ content: { sha: 'newsha' } });
  };
  await flushQueue();
  assert.equal(store.queue.length, 0);
  assert.equal(store.remoteIndex['data/history/a.json'], 'newsha');
});
await ok('flushQueue keeps and marks failed items', async () => {
  store.queue = [];
  store.enqueue('data/history/b.json', { v: 1 });
  fetchImpl = async (url, opts = {}) => {
    if ((opts.method || 'GET') === 'GET') return resJson({}, 404);
    return resJson({ message: 'boom' }, 500);
  };
  await flushQueue();
  assert.equal(store.queue.length, 1);
  assert.equal(store.queue[0].attempts, 1);
  store.queue = [];
});
await ok('INVARIANT: re-save during in-flight upload is never lost', async () => {
  store.queue = [];
  store.enqueue('data/history/c.json', { v: 1 });
  let releasePut;
  const gate = new Promise((r) => { releasePut = r; });
  fetchImpl = async (url, opts = {}) => {
    if ((opts.method || 'GET') === 'GET') return resJson({}, 404);
    await gate; // PUT hangs until released
    return resJson({ content: { sha: 's-old' } });
  };
  const flight = flushQueue();
  await sleep(5);
  store.enqueue('data/history/c.json', { v: 2 }); // user re-saves mid-upload
  await sleep(5);
  releasePut();
  await flight;
  assert.equal(store.queue.length, 1, 'newer write must survive the old upload completing');
  assert.equal(store.queue[0].content.v, 2);
  store.queue = [];
});
await ok('INVARIANT: a same-millisecond re-save is never lost (seq breaks the queuedAt tie)', async () => {
  store.queue = [];
  const realNow = Date.now;
  const frozen = realNow();
  Date.now = () => frozen; // both saves land inside one millisecond
  try {
    store.enqueue('data/history/ms.json', { v: 1 });
    let releasePut;
    const gate = new Promise((r) => { releasePut = r; });
    fetchImpl = async (url, opts = {}) => {
      if ((opts.method || 'GET') === 'GET') return resJson({}, 404);
      await gate;
      return resJson({ content: { sha: 's1' } });
    };
    const flight = flushQueue();
    await sleep(5);
    store.enqueue('data/history/ms.json', { v: 2 }); // identical queuedAt to v1
    releasePut();
    await flight;
    assert.equal(store.queue.length, 1, 'an equal timestamp must not dequeue the unsent replacement');
    assert.equal(store.queue[0].content.v, 2);
  } finally {
    Date.now = realNow;
  }
  store.queue = [];
});
await ok('a failed upload never blames the replacement queued mid-flight', async () => {
  store.queue = [];
  store.enqueue('data/history/m.json', { v: 1 });
  let releasePut;
  const gate = new Promise((r) => { releasePut = r; });
  fetchImpl = async (url, opts = {}) => {
    if ((opts.method || 'GET') === 'GET') return resJson({}, 404);
    await gate;
    return resJson({ message: 'boom' }, 500); // the OLD op fails after the re-save
  };
  const flight = flushQueue();
  await sleep(5);
  store.enqueue('data/history/m.json', { v: 2 }); // replacement, never attempted
  releasePut();
  await flight;
  assert.equal(store.queue.length, 1);
  assert.equal(store.queue[0].content.v, 2);
  assert.equal(store.queue[0].attempts, 0, 'the fresh item must not inherit the dead op’s backoff');
  assert.equal(store.queue[0].lastError, undefined);
  store.queue = [];
});
await ok("every API request bypasses the HTTP cache (cache: 'no-store')", async () => {
  store.settings.token = 't';
  store.queue = [];
  store.enqueue('data/history/nc.json', { v: 1 });
  const caches = [];
  fetchImpl = async (url, opts = {}) => {
    caches.push(opts.cache);
    if ((opts.method || 'GET') === 'GET') return resJson({}, 404);
    return resJson({ content: { sha: 's' } });
  };
  await flushQueue();
  assert.ok(caches.length >= 2, 'expected the sha GET and the PUT');
  assert.ok(caches.every((c) => c === 'no-store'),
    "GitHub's 60s HTTP cache must never serve a stale sha or file body");
});
await ok('force flush ignores the backoff window (user-initiated sync)', async () => {
  store.queue = [];
  store.enqueue('data/history/f.json', { v: 1 });
  store.queue[0].attempts = 2;
  store.queue[0].lastAttemptAt = Date.now(); // deep inside the backoff window
  let puts = 0;
  fetchImpl = async (url, opts = {}) => {
    if ((opts.method || 'GET') === 'GET') return resJson({}, 404);
    puts += 1;
    return resJson({ content: { sha: 's' } });
  };
  await flushQueue(); // unforced: the window holds
  assert.equal(puts, 0);
  await flushQueue({ force: true }); // a deliberate tap punches through
  assert.equal(puts, 1);
  assert.equal(store.queue.length, 0);
});
await ok('a force flush during an in-flight background flush is queued, not swallowed', async () => {
  store.settings.token = 't';
  store.queue = [];
  store.enqueue('data/history/bg.json', { v: 1 });
  store.enqueue('data/history/stuck.json', { v: 1 });
  store.queue[1].attempts = 2;
  store.queue[1].lastAttemptAt = Date.now(); // deep in backoff: only force sends it
  let releasePut;
  const gate = new Promise((r) => { releasePut = r; });
  const puts = [];
  fetchImpl = async (url, opts = {}) => {
    if ((opts.method || 'GET') === 'GET') return resJson({}, 404);
    puts.push(url);
    if (url.includes('bg.json')) await gate;
    return resJson({ content: { sha: 's' } });
  };
  const background = flushQueue(); // holds the reentrancy lock across the gated PUT
  await sleep(5);
  const forced = flushQueue({ force: true }); // user taps Sync mid-flight
  await sleep(5);
  assert.equal(puts.some((u) => u.includes('stuck.json')), false, 'the forced pass waits for the lock');
  releasePut();
  await background;
  await forced;
  assert.ok(puts.some((u) => u.includes('stuck.json')), 'the deliberate tap ultimately punched through the backoff');
  assert.equal(store.queue.length, 0);
});
await ok('a queued delete lands via the DELETE endpoint with a fresh sha', async () => {
  store.settings.token = 't';
  store.queue = []; store.history = [];
  store.upsertEntry({ date: '2026-07-05', session_type: 'PushA', exercises: [] }, { enqueue: false });
  const entry = store.history[0];
  store.remoteIndex = { 'data/history/2026-07-05-pusha.json': 'sha-stale' };
  store.deleteEntry(entry);
  assert.equal(store.history.length, 0, 'the night leaves local history immediately');
  assert.equal(store.queue.length, 1);
  assert.equal(store.queue[0].op, 'delete');
  assert.equal(store.syncStatus(), 'pending', 'a queued delete shows as pending sync');
  const calls = [];
  fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    if ((opts.method || 'GET') === 'GET') return resJson({ sha: 'sha-live', content: b64({}) });
    return resJson({ content: null, commit: { sha: 'c1' } });
  };
  await flushQueue();
  assert.equal(store.queue.length, 0, 'the delete left the queue after landing');
  const del = calls.find((c) => c.method === 'DELETE');
  assert.ok(del, 'a DELETE request was made');
  assert.equal(del.body.sha, 'sha-live', 'the delete refreshed and sent the LIVE sha, not the stale index one');
  assert.ok(!('data/history/2026-07-05-pusha.json' in store.remoteIndex), 'the remote index forgets the file');
  // deleting a file the remote never had (or already lost) is a success, not an error
  store.deleteEntry({ date: '2026-07-06', session_type: 'PullA', exercises: [] });
  fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if ((opts.method || 'GET') === 'GET') return resJson({}, 404);
    throw new Error('DELETE must not fire when the file is already gone');
  };
  await flushQueue();
  assert.equal(store.queue.length, 0, 'an already-gone file dequeues cleanly');
  store.queue = []; store.history = [];
});
await ok('INVARIANT: a re-log replaces a queued delete — flush PUTs and never DELETEs', async () => {
  store.settings.token = 't';
  store.queue = []; store.history = [];
  const entry = { date: '2026-07-04', session_type: 'LegsB', exercises: [] };
  store.upsertEntry(entry, { enqueue: false });
  store.deleteEntry(store.history[0]); // queued delete...
  store.upsertEntry(entry); // ...then the user re-logs the same night
  assert.equal(store.queue.length, 1, 'the write replaced the delete — one item per path');
  assert.equal(store.queue[0].op, undefined);
  const methods = [];
  fetchImpl = async (url, opts = {}) => {
    methods.push(opts.method || 'GET');
    if (opts.method === 'DELETE') throw new Error('DELETE must not fire for a replaced delete');
    if ((opts.method || 'GET') === 'GET') return resJson({}, 404);
    return resJson({ content: { sha: 's' } });
  };
  await flushQueue();
  assert.ok(methods.includes('PUT'), 'the night was re-uploaded');
  assert.ok(!methods.includes('DELETE'));
  assert.equal(store.queue.length, 0);
  store.queue = []; store.history = [];
});
await ok('INVARIANT: a delete queued during an in-flight upload survives and lands', async () => {
  store.queue = []; store.history = [];
  const entry = { date: '2026-07-07', session_type: 'PushB', exercises: [] };
  store.upsertEntry(entry); // queues the write
  let releasePut;
  const gate = new Promise((r) => { releasePut = r; });
  fetchImpl = async (url, opts = {}) => {
    if ((opts.method || 'GET') === 'GET') return resJson({}, 404);
    await gate;
    return resJson({ content: { sha: 's-write' } });
  };
  const flight = flushQueue();
  await sleep(5);
  store.deleteEntry(entry); // the user deletes the night while its upload hangs
  releasePut();
  await flight;
  assert.equal(store.queue.length, 1, 'the delete must survive the old upload completing');
  assert.equal(store.queue[0].op, 'delete');
  const calls = [];
  fetchImpl = async (url, opts = {}) => {
    calls.push(opts.method || 'GET');
    if ((opts.method || 'GET') === 'GET') return resJson({ sha: 'live', content: b64({}) });
    return resJson({ commit: { sha: 'c' } });
  };
  await flushQueue();
  assert.ok(calls.includes('DELETE'), 'the second flush issues the DELETE');
  assert.equal(store.queue.length, 0);
  store.queue = []; store.history = [];
});
await ok('a flush where nothing uploads does not advance lastSync', async () => {
  store.queue = [];
  store.enqueue('data/history/g.json', { v: 1 });
  store.meta.lastSync = 111;
  fetchImpl = async (url, opts = {}) => {
    if ((opts.method || 'GET') === 'GET') return resJson({}, 404);
    return resJson({ message: 'nope' }, 500);
  };
  await flushQueue();
  assert.equal(store.meta.lastSync, 111, 'an all-fail flush must not mask an older error in syncStatus');
  store.queue = [];
});

// ——— sync: pullRemote ———
await ok('INVARIANT: queued paths are never overwritten by remote; new files merge', async () => {
  store.settings.token = 't';
  store.history = [];
  store.queue = [];
  store.remoteIndex = {};
  const localEntry = { date: '2026-07-01', session_type: 'PushA', exercises: [{ id: 'local', name: 'local', sets: [] }] };
  store.upsertEntry(localEntry); // enqueues data/history/2026-07-01-pusha.json
  const remotePlan = { version: 3, marker: 'remote-plan' };
  const remoteEntry = { date: '2026-07-02', session_type: 'PullA', exercises: [] };
  const fetched = [];
  fetchImpl = async (url) => {
    fetched.push(url);
    if (url.includes('data/plan.json')) return resJson({ content: b64(remotePlan), sha: 'plan2' });
    if (url.endsWith('/contents/data/history?ref=main')) {
      return resJson([
        { name: '2026-07-01-pusha.json', sha: 'REMOTE-A' },
        { name: '2026-07-02-pulla.json', sha: 'REMOTE-B' },
      ]);
    }
    if (url.includes('2026-07-02-pulla.json')) return resJson({ content: b64(remoteEntry), sha: 'REMOTE-B' });
    if (url.includes('2026-07-01-pusha.json')) throw new Error('MUST NOT fetch a queued path');
    return resJson({}, 404);
  };
  await pullRemote();
  assert.deepEqual(store.plan, remotePlan);
  assert.equal(store.history.length, 2);
  assert.equal(store.history[0].exercises[0].id, 'local', 'queued local entry untouched');
  assert.equal(fetched.some((u) => u.includes('2026-07-01-pusha.json')), false);
  assert.equal(store.queue.length, 1, 'queue untouched by pull');
  store.queue = [];
});
await ok('INVARIANT: an entry enqueued MID-pull is never overwritten by remote', async () => {
  store.settings.token = 't';
  store.history = [];
  store.queue = [];
  store.remoteIndex = {};
  const remoteEntry = { date: '2026-07-03', session_type: 'LegsA', exercises: [{ id: 'stale-remote', name: 'x', sets: [] }] };
  fetchImpl = async (url) => {
    if (url.includes('data/plan.json')) return resJson({}, 404);
    if (url.endsWith('/contents/data/history?ref=main')) {
      return resJson([{ name: '2026-07-03-legsa.json', sha: 'R-1' }]);
    }
    if (url.includes('2026-07-03-legsa.json')) {
      // the user finishes and saves this very entry while its download is in flight
      store.upsertEntry({ date: '2026-07-03', session_type: 'LegsA', exercises: [{ id: 'fresher-local', name: 'x', sets: [] }] });
      return resJson({ content: b64(remoteEntry), sha: 'R-1' });
    }
    return resJson({}, 404);
  };
  await pullRemote();
  assert.equal(store.history.length, 1);
  assert.equal(store.history[0].exercises[0].id, 'fresher-local', 'the mid-pull local save must win');
  assert.equal(store.queue.length, 1, 'the fresh entry stays queued for upload');
  store.queue = [];
  store.history = [];
});
await ok("pullRemote bypasses the HTTP cache on every request (plan, coach, decisions, listing, file)", async () => {
  store.settings.token = 't';
  store.queue = []; store.history = []; store.remoteIndex = {};
  const caches = [];
  fetchImpl = async (url, opts = {}) => {
    caches.push(opts.cache);
    if (url.includes('data/plan.json')) return resJson({}, 404);
    if (url.includes('data/coach/latest.json')) return resJson({}, 404);
    if (url.includes('data/coach/decisions.json')) return resJson({}, 404);
    if (url.includes('data/coach/program.json')) return resJson({}, 404);
    if (url.endsWith('/contents/data/history?ref=main')) return resJson([{ name: '2026-07-20-pusha.json', sha: 'R' }]);
    if (url.includes('2026-07-20-pusha.json')) return resJson({ content: b64({ date: '2026-07-20', session_type: 'PushA', exercises: [] }), sha: 'R' });
    return resJson({}, 404);
  };
  await pullRemote();
  assert.equal(caches.length, 7, 'expected the plan GET, the coach GET, the program GET, the decisions GET, the history listing, one file GET, and the day-log listing');
  assert.ok(caches.every((c) => c === 'no-store'),
    "GitHub's 60s HTTP cache must never serve a stale sha or file body to a pull");
  store.history = []; store.remoteIndex = {};
});
await ok('pullRemote stores the coach review; a 404 clears it honestly', async () => {
  store.settings.token = 't';
  store.queue = []; store.history = []; store.remoteIndex = {};
  const pkt = { date: '2026-07-22', reviewed_through: '2026-07-21', brief: 'Legs B tonight.', overrides: [] };
  fetchImpl = async (url) => {
    if (url.includes('data/coach/latest.json')) return resJson({ content: b64(pkt), sha: 'C1' });
    if (url.includes('data/plan.json')) return resJson({}, 404);
    if (url.endsWith('/contents/data/history?ref=main')) return resJson([]);
    return resJson({}, 404);
  };
  await pullRemote();
  assert.deepEqual(store.coach, pkt, 'the committed review must reach the store');
  fetchImpl = async (url) => resJson({}, 404); // review file deleted remotely
  await pullRemote();
  assert.equal(store.coach, null, 'a vanished review must never linger as fresh');
});
await ok('pullRemote stores the trainer’s program and the live plan runs it; without one the decisions overlay runs', async () => {
  store.settings.token = 't';
  store.queue = []; store.history = []; store.remoteIndex = {};
  const { readFileSync } = await import('node:fs');
  const plan = JSON.parse(readFileSync(new URL('../data/plan.json', import.meta.url), 'utf8'));
  store.plan = plan;
  store.decisions = [{ proposal: { date: '2026-07-22', kind: 'remove', exercise: 'face-pulls', scope: 'PushA' }, decision: 'accepted', decided_at: '2026-07-22T19:00:00.000Z' }];
  store.program = null;
  assert.equal(store.livePlan().sessions.PushA.exercises.some((x) => x.id === 'face-pulls'), false, 'the overlay must still run before a program exists');
  const program = { version: 7, date: '2026-10-14', sessions: { PushA: { name: 'Push A', exercises: [{ id: 'machine-chest-press', sets: 4, repMin: 8, repMax: 10, rest: 120 }] } }, changes: [{ version: 7, date: '2026-10-14', kind: 'sets', why: 'w', evidence: [] }] };
  fetchImpl = async (url) => {
    if (url.includes('data/coach/program.json')) return resJson({ content: b64(program), sha: 'P1' });
    if (url.endsWith('/contents/data/history?ref=main')) return resJson([]);
    return resJson({}, 404);
  };
  await pullRemote();
  assert.deepEqual(store.program, program, 'the committed program must reach the store');
  assert.deepEqual(store.livePlan().sessions.PushA.exercises.map((x) => x.id), ['machine-chest-press'], 'the live plan must run the program file');
  // Since 7 Dec the program's days ARE the days: a day it leaves out is not
  // revived from plan.json (it would have brought back a day the trainer
  // dropped), and the rotation runs what the program has.
  assert.equal(store.livePlan().sessions.PullA, undefined, 'a day the program does not have is not a day');
  assert.deepEqual(store.livePlan().rotation, ['PushA']);
  // the dot: what this phone has not shown him yet
  store.settings.seenProgramVersion = 0;
  assert.equal(store.unseenProgramChanges().length, 1);
  store.markProgramSeen();
  assert.equal(store.settings.seenProgramVersion, 7);
  assert.equal(store.unseenProgramChanges().length, 0);
  // and it survives a reload of the store's own persistence
  assert.deepEqual(JSON.parse(localStorage.getItem('p3.program')), program);
  store.program = null; store.decisions = []; store.settings.seenProgramVersion = 0;
});
await ok('INVARIANT: a pull racing a flush never reverts the flushed remote index', async () => {
  // app.js fires flushQueue() and pullRemote() together on every foregrounding
  // — the pull must not resurrect a just-deleted path or shadow a fresh sha.
  store.settings.token = 't';
  store.queue = []; store.history = [];
  const delPath = 'data/history/2026-07-01-pusha.json';
  const upPath = 'data/history/2026-07-02-pulla.json';
  store.remoteIndex = { [delPath]: 'sha-d-old' };
  store.enqueue(upPath, { date: '2026-07-02', session_type: 'PullA', exercises: [] });
  store.enqueueDelete(delPath);
  let releaseFlush; const flushGate = new Promise((r) => { releaseFlush = r; });
  let releasePull; const pullGate = new Promise((r) => { releasePull = r; });
  let dDeleted = false;
  fetchImpl = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    if (method === 'PUT') { await flushGate; return resJson({ content: { sha: 'sha-u-new' } }); }
    if (method === 'DELETE') { dDeleted = true; return resJson({ commit: { sha: 'c' } }); }
    if (url.includes('data/plan.json')) return resJson({}, 404);
    if (url.endsWith('/contents/data/history?ref=main')) {
      // listing fetched BEFORE the delete lands: it still shows the doomed file
      return resJson([
        { name: '2026-07-01-pusha.json', sha: 'sha-d-old' },
        { name: '2026-07-03-legsa.json', sha: 'sha-g' },
      ]);
    }
    if (url.includes('2026-07-01-pusha.json')) {
      return dDeleted ? resJson({}, 404) : resJson({ sha: 'sha-d-old', content: b64({}) });
    }
    if (url.includes('2026-07-03-legsa.json')) {
      await pullGate; // hold the pull open until the flush has fully landed
      return resJson({ content: b64({ date: '2026-07-03', session_type: 'LegsA', exercises: [] }), sha: 'sha-g' });
    }
    return resJson({}, 404);
  };
  const flush = flushQueue();
  const pull = pullRemote(); // concurrent, exactly like the foregrounding path
  await sleep(5); // pull is parked mid-loop; flush is parked on its PUT
  releaseFlush();
  await flush; // the flush lands: index gains sha-u-new, loses the deleted path
  releasePull();
  await pull; // the pull finishes AFTER — it must not undo any of that
  assert.equal(store.remoteIndex[upPath], 'sha-u-new', 'pull reverted the freshly uploaded sha');
  assert.ok(!(delPath in store.remoteIndex), 'pull resurrected a deleted path in the remote index');
  assert.equal(store.remoteIndex['data/history/2026-07-03-legsa.json'], 'sha-g', 'the pulled file still merged');
  assert.equal(store.queue.length, 0);
  store.queue = []; store.history = []; store.remoteIndex = {};
});

// ——— importer ———
await ok('importSeedBundle validates and enqueues everything', () => {
  assert.throws(() => importSeedBundle({ kind: 'nope' }));
  store.history = [];
  store.queue = [];
  const count = importSeedBundle({
    kind: 'protocol-seed', version: 3,
    plan: { version: 3 },
    history: [{ date: '2026-01-01', session_type: 'PushA', exercises: [] }],
  });
  assert.equal(count, 1);
  assert.equal(store.queue.length, 2); // plan + 1 entry
  assert.equal(store.queue[0].path, 'data/plan.json');
});

// ——— universes: the world pool ———
const { UNIVERSES, pickWorld, worldDef, universeOf } = await import('../js/worlds.js');

await ok('every session type has a universe with 8+ worlds and full copy', () => {
  const types = ['PushA', 'PullA', 'LegsA', 'PushB', 'PullB', 'LegsB'];
  assert.deepEqual(Object.keys(UNIVERSES).sort(), [...types].sort());
  const allCls = new Set();
  for (const t of types) {
    const U = UNIVERSES[t];
    assert.ok(U.worlds.length >= 8, `${t} needs 8+ worlds, has ${U.worlds.length}`);
    assert.equal(new Set(U.worlds.map((w) => w.id)).size, U.worlds.length, `${t} world ids must be unique`);
    for (const k of ['log', 'rest', 'results', 'objDone', 'pr', 'finish', 'trophyNote']) {
      assert.ok(U.copy[k], `${t} copy.${k} missing`);
    }
    for (const w of U.worlds) {
      assert.ok(typeof w.scene === 'function' && w.scene().length > 200, `${t}/${w.id} scene builds`);
      assert.ok(!allCls.has(w.cls), `world cls ${w.cls} reused`);
      allCls.add(w.cls);
    }
  }
});
await ok('INVARIANT: no world repeats until the universe pool is exhausted', () => {
  localStorage.removeItem('p3.worldPools');
  for (const t of Object.keys(UNIVERSES)) {
    const n = UNIVERSES[t].worlds.length;
    const first = Array.from({ length: n }, () => pickWorld(t));
    assert.equal(new Set(first).size, n, `${t} first cycle repeated a world: ${first}`);
    const second = Array.from({ length: n }, () => pickWorld(t));
    assert.equal(new Set(second).size, n, `${t} reshuffled cycle repeated a world`);
  }
});
await ok('INVARIANT: a fresh shuffle never opens with the world just served', () => {
  for (let trial = 0; trial < 40; trial++) {
    localStorage.removeItem('p3.worldPools');
    const t = ['PushA', 'PullA', 'LegsA', 'PushB', 'PullB', 'LegsB'][trial % 6];
    const n = UNIVERSES[t].worlds.length;
    let last = null;
    for (let i = 0; i < n * 2 + 1; i++) {
      const id = pickWorld(t);
      assert.notEqual(id, last, `${t} served ${id} twice in a row (draw ${i})`);
      last = id;
    }
  }
});
await ok('pickWorld survives a corrupted pool and unknown ids', () => {
  localStorage.setItem('p3.worldPools', JSON.stringify({ PushA: ['deleted-world'], PullA: 'garbage' }));
  const a = pickWorld('PushA');
  assert.ok(UNIVERSES.PushA.worlds.some((w) => w.id === a));
  const b = pickWorld('PullA');
  assert.ok(UNIVERSES.PullA.worlds.some((w) => w.id === b));
  localStorage.setItem('p3.worldPools', '{not json');
  assert.ok(pickWorld('LegsB'));
  // A day the trainer named itself borrows one of the six universes, the same
  // one every time (2026-12-07: the trainer may name any day it likes).
  const u1 = universeOf('Upper1'), u2 = universeOf('Upper1');
  assert.ok(u1 && u1 === u2, 'stable universe for a trainer-named day');
  const drawn = pickWorld('Upper1'); // draw once: each call takes a new world off the deck
  assert.ok(u1.worlds.some((w) => w.id === drawn));
  assert.equal(universeOf(''), undefined);
  assert.equal(pickWorld(''), null);
});
await ok('worldDef resolves saved ids and falls back for unknown/legacy entries', () => {
  assert.equal(worldDef('PullA', 'whalefall').name, 'Whale-Fall City');
  assert.equal(worldDef('PullA', 'no-such-world').id, UNIVERSES.PullA.worlds[0].id);
  assert.equal(worldDef('PullA', null).id, UNIVERSES.PullA.worlds[0].id);
});

// ——— the arcade ———
// Importing the registry under node is itself a test: game modules must be
// data-clean at import time (Phaser only ever touched inside create()).
const { GAMES, gameFor, saveBest, bestFor } = await import('../js/game/registry.js');

await ok('every one of the 48 worlds has a mini-game config', () => {
  for (const [type, U] of Object.entries(UNIVERSES)) {
    assert.ok(GAMES[U.cls], `${U.cls} universe has no game module`);
    for (const w of U.worlds) {
      const spec = gameFor(U.cls, w.cls);
      assert.ok(spec, `${w.cls} has no game config`);
      assert.ok(spec.cfg.name, `${w.cls} game config missing a name`);
      assert.ok(typeof spec.create === 'function', `${U.cls} game missing create()`);
      assert.ok(spec.title, `${U.cls} game missing TITLE`);
    }
  }
});
await ok('every world lives in exactly one game module', () => {
  const seen = new Map();
  for (const [key, mod] of Object.entries(GAMES)) {
    for (const w of Object.keys(mod.WORLDS)) {
      assert.ok(!seen.has(w), `${w} defined in both ${seen.get(w)} and ${key}`);
      seen.set(w, key);
    }
  }
  const all = Object.values(UNIVERSES).flatMap((U) => U.worlds.map((w) => w.cls));
  assert.equal(seen.size, all.length, 'orphan game configs exist');
  for (const cls of all) assert.ok(seen.has(cls), `${cls} uncovered`);
});
await ok('the six mechanics are distinct and every world config can paint its sky', () => {
  const titles = new Set();
  for (const [key, mod] of Object.entries(GAMES)) {
    assert.ok(mod.TITLE, `${key} missing TITLE`);
    assert.ok(!titles.has(mod.TITLE), `${mod.TITLE} used by two universes`);
    titles.add(mod.TITLE);
    assert.equal(typeof mod.create, 'function', `${key} missing create()`);
    assert.ok(Array.isArray(mod.STARS) && mod.STARS.length === 3, `${key} missing STARS thresholds`);
    assert.ok(typeof mod.VERB === 'string' && mod.VERB.length, `${key} missing its VERB card`);
    assert.ok(mod.HELP && typeof mod.HELP.goal === 'string' && typeof mod.HELP.how === 'string',
      `${key} missing HELP instructions (goal/how)`);
    for (const [w, cfg] of Object.entries(mod.WORLDS)) {
      assert.ok(Array.isArray(cfg.sky) && cfg.sky.length >= 2, `${w} has no sky gradient`);
      assert.ok(cfg.name, `${w} has no display name`);
    }
  }
  assert.equal(titles.size, 6, 'expected exactly six game mechanics');
});
await ok('the playable-universe sets in components.js and overlay.js match the registry', async () => {
  const { readFileSync } = await import('node:fs');
  for (const file of ['../js/components.js', '../js/game/overlay.js']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    const m = src.match(/GAME_UNIVERSES = new Set\(\[([^\]]*)\]\)/);
    assert.ok(m, `${file} lost its GAME_UNIVERSES set`);
    const set = new Set([...m[1].matchAll(/'([a-z]+)'/g)].map((x) => x[1]));
    for (const g of Object.keys(GAMES)) assert.ok(set.has(g), `${file} missing universe ${g} — Play button would never appear`);
    for (const s of set) assert.ok(GAMES[s], `${file} lists ${s} but no game module exists — Play would silently no-op`);
  }
});
await ok('sw shell carries EVERY module the app imports (derived, not a whitelist)', async () => {
  // A hand-maintained list let js/game/stats.js — imported by views/log.js on
  // the boot path — sit outside the shell, so an offline load after any
  // update opened a dead app. Walk the real import graph instead: this test
  // cannot go stale when a module is split out.
  const { readFileSync, existsSync } = await import('node:fs');
  const { dirname, join, normalize } = await import('node:path');
  const root = new URL('..', import.meta.url).pathname;
  const sw = readFileSync(join(root, 'sw.js'), 'utf8');
  const seen = new Set();
  const walk = (rel) => {
    if (seen.has(rel) || !existsSync(join(root, rel))) return;
    seen.add(rel);
    const src = readFileSync(join(root, rel), 'utf8');
    // static `from '…'` plus lazy `import('…')` — the arcade is dynamic and
    // needs to work offline exactly as much as the rest.
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
      walk(normalize(join(dirname(rel), m[1])));
    }
  };
  walk('js/app.js');
  for (const f of seen) {
    assert.ok(sw.includes(`'${f}'`), `sw.js SHELL is missing ${f} — offline load would 404 on it`);
  }
  assert.ok(seen.has('js/game/stats.js'), 'import walk failed to reach a known lazy module');
  assert.ok(sw.includes("'vendor/phaser.min.js'"), 'phaser vendor missing from the shell');
  assert.ok(!sw.includes('matter.min.js'), 'stale matter vendor still in the shell');
  assert.ok(!sw.includes("'js/game/engine.js'"), 'deleted engine still in the shell');
});
await ok('best scores persist per world and only improve', () => {
  localStorage.removeItem('p3.gameBests');
  assert.equal(bestFor('dojo-stairs'), 0);
  assert.equal(saveBest('dojo-stairs', 120), true);
  assert.equal(saveBest('dojo-stairs', 90), false);
  assert.equal(bestFor('dojo-stairs'), 120);
  assert.equal(saveBest('dojo-stairs', 150), true);
  assert.equal(bestFor('dojo-stairs'), 150);
  localStorage.setItem('p3.gameBests', '{corrupt');
  assert.equal(bestFor('dojo-stairs'), 0); // corruption never throws
});
await ok('star medals persist independently of score records (legacy-safe)', async () => {
  const { starsFor } = await import('../js/game/registry.js');
  localStorage.setItem('p3.gameBests', JSON.stringify({ 'deep-void': 200 })); // legacy number
  assert.equal(bestFor('deep-void'), 200);
  assert.equal(starsFor('deep-void'), 0);
  assert.equal(saveBest('deep-void', 150, 2), false); // stars improve, score doesn't -> not a record
  assert.equal(starsFor('deep-void'), 2);
  assert.equal(bestFor('deep-void'), 200); // score high water kept
  assert.equal(saveBest('deep-void', 260, 1), true); // record, stars keep their high
  assert.equal(bestFor('deep-void'), 260);
  assert.equal(starsFor('deep-void'), 2);
});
await ok('career ledger counts each run once (agg: skips accrue) and self-heals old 2x data', async () => {
  const { readStats } = await import('../js/game/registry.js');
  // Migration: an un-flagged ledger (written while saveBest double-accrued)
  // reads back halved exactly once — best is a max and is never touched.
  localStorage.setItem('p3.gameStats', JSON.stringify({ plays: 8, score: 400, best: 90, day: 1, streak: 1, streakBest: 1 }));
  let s = readStats();
  assert.equal(s.plays, 4);
  assert.equal(s.score, 200);
  assert.equal(s.best, 90);
  assert.equal(readStats().plays, 4); // v:2 stamped — a second read must not halve again
  // A banked run persists per-world AND under the 'agg:' game ceiling; only
  // the per-world write may feed the ledger, or every run counts double.
  localStorage.removeItem('p3.gameBests');
  saveBest('atoll-wreck', 50, 1);
  saveBest('agg:atoll', 50, 1);
  s = readStats();
  assert.equal(s.plays, 5);
  assert.equal(s.score, 250);
});

// ——— release integrity ———
await ok('sw.js build line matches js/version.js (update-detection guard)', async () => {
  const { readFileSync } = await import('node:fs');
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const ver = readFileSync(new URL('../js/version.js', import.meta.url), 'utf8');
  const build = sw.match(/\/\/ build: (v\d+)/)?.[1];
  const version = ver.match(/PROTOCOL_VERSION = '(v\d+)'/)?.[1];
  assert.ok(build, 'sw.js is missing its "// build: vN" line — without a byte change, browsers may not fetch the new release');
  assert.equal(build, version, `sw.js says ${build} but js/version.js says ${version} — bump BOTH on every release`);
});

// ——— Conditioning entries coexist with the day's lift (the overwrite trap) ———
await ok('a conditioning session and a same-day lift both persist (distinct paths)', () => {
  store.replaceHistory([]);
  const lift = { date: '2026-07-25', session_type: 'LegsA', phase: 'meso1', exercises: [{ id: 'leg-press', name: 'LP', sets: [{ weight: 200, reps: 8 }] }] };
  const cardio = { date: '2026-07-25', session_type: 'cardio', supplemental: true, exercises: [], conditioning: { modality: 'Run', mins: 25, intensity: 'Easy' } };
  store.upsertEntry(lift, { enqueue: false });
  store.upsertEntry(cardio, { enqueue: false });
  assert.equal(store.history.length, 2);
  assert.deepEqual(
    store.history.map((e) => store.entryPath(e)).sort(),
    ['data/history/2026-07-25-cardio.json', 'data/history/2026-07-25-legsa.json'],
  );
  assert.equal(store.history.find((e) => e.session_type === 'LegsA').exercises[0].sets[0].weight, 200);
});

// ——— The card's own sentences, against the real plan and the real log ———
// The failure this guards is the one that has burned this repo twice: a number
// on screen and a sentence underneath it describing something else. It renders
// the ACTUAL BASIS copy for every lift of every session and reads it back.
await ok('no card claims a repeat it did not make, and none asks for reps its own note contradicts', async () => {
  globalThis.document ??= {
    addEventListener() {}, querySelector: () => null,
    documentElement: { dataset: {}, style: { setProperty() {} }, classList: { add() {}, remove() {} } },
    body: { classList: { add() {}, remove() {} } },
    createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {}, addEventListener() {}, remove() {} }),
  };
  globalThis.window ??= { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) };
  const { readFileSync, readdirSync } = await import('node:fs');
  const E = await import('../js/engine.js');
  const { BASIS } = await import('../js/views/preview.js');
  const read = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'));
  const plan = E.effectivePlan(read('data/plan.json'), read('data/coach/decisions.json'));
  // The REAL log, not the seed bundle — the bundle stops in February, so a
  // sweep over it renders seed cards and never reaches the repeat path where
  // every one of these failures lived.
  const history = readdirSync(new URL('../data/history', import.meta.url))
    .filter((f) => f.endsWith('.json'))
    .map((f) => read(`data/history/${f}`))
    .sort((a, b) => a.date.localeCompare(b.date));
  const phaseInfo = E.phaseForDate(plan, '2026-07-31');
  store.plan = plan; // the copy names other days through the store, as the app does
  let rows = 0;
  for (const type of plan.rotation) {
    for (const r of E.previewSession(plan, history, type, phaseInfo, null)) {
      rows++;
      const why = (BASIS[r.basis]?.(r) ?? '').replace(/<[^>]+>/g, '');
      assert.ok(why, `${type}/${r.id}: no sentence at all`);
      // 1. The rep ask and the sentence agree. Since 7 Dec a held weight asks
      //    one rep over the weakest set (12 → 20 on neck flexion was the
      //    failure), so any ask under repMax must be NAMED in the sentence as
      //    tonight's number, beside what earns the raise.
      if (r.basis === 'repeat' && !r.bodyweight) {
        const ask = Math.min(...r.sets.map((s) => s.reps));
        assert.ok(r.sets.every((s) => s.reps === ask && s.reps >= r.repMin && s.reps <= r.repMax),
          `${type}/${r.id}: card asks ${r.sets.map((s) => s.reps).join('/')} reps, not one number inside ${r.repMin}-${r.repMax}`);
        if (ask < r.repMax) assert.ok(why.includes(`Tonight: ${ask} `) && why.includes(`Reach ${r.repMax}`),
          `${type}/${r.id}: asks ${ask} but the sentence does not say so: ${why}`);
        assert.ok(r.sets.every((s) => s.weight === r.sets[0].weight), `${type}/${r.id}: more than one working weight`);
      }
      // 2. "Exactly" is a claim about numbers the user can see. It was being
      //    printed over sets that had been snapped, padded, trimmed or clamped.
      assert.ok(!/exactly/i.test(why), `${type}/${r.id}: still claims "exactly" — ${why}`);
      // 2b. A set COUNT that differs from last visit is named, on EVERY basis.
      //     `cross` was the last card that could quietly show four rows over a
      //     two-set night.
      if (r.last?.sets?.length && r.last.sets.length !== r.sets.length && !r.bodyweight) {
        assert.match(why, /padded|cut to|trimmed/i,
          `${type}/${r.id}: shows ${r.sets.length} sets against a ${r.last.sets.length}-set night, unexplained — ${why}`);
      }
      // 2c. v84 retired the machine ladders: there is no grid a chosen weight
      //     has to sit on any more, so no loadability check here. The rows
      //     must still carry the unit the card shows them in.
      assert.ok(r.unit === 'lb' || r.unit === 'kg', `${type}/${r.id}: no display unit on the row`);
      // 3. Every weight that moved off the LAST strip is accounted for in words.
      if (r.basis === 'repeat' && r.last?.sets?.length) {
        const prev = r.last.sets;
        const off = Math.max(0, prev.length - r.sets.length);
        const moved = r.sets.some((s, i) => (s.weight ?? 0) !== (prev[i + off]?.weight ?? 0))
          || r.sets.length !== prev.length;
        assert.equal(moved, /one working weight|padded|cut to/.test(why),
          `${type}/${r.id}: weights ${moved ? 'moved but the card is silent' : 'held but the card claims a change'} — ${why}`);
        // 4. A held weight is printed exactly as he logged it — no machine
        //    model rewrites his number (v84). Since 7 Dec it is the heaviest
        //    weight he moved INSIDE the range: never below any such set.
        const floor = E.workingWeight(prev, r.repMin) ?? 0;
        r.sets.forEach((s, i) => {
          if (s.weight > 0 && floor > 0) assert.ok(s.weight >= floor, `${type}/${r.id} set ${i + 1}: ${s.weight} is below the ${floor} he held inside the range`);
        });
        // 5. A rep ask BELOW what he logged AT THE WORKING WEIGHT only happens
        //    when he went past the top of the range — and the card says so.
        const atW = prev.filter((q) => q.weight === r.sets[0].weight);
        const under = atW.some((q) => (q.reps ?? 0) > r.sets[0].reps);
        if (under) {
          assert.ok(/past the top of the range/.test(why) || why.includes(`Tonight: ${r.sets[0].reps} `),
            `${type}/${r.id}: asks for fewer reps than logged with no explanation — ${why}`);
        }
      }
    }
  }
  assert.ok(rows > 30, `only ${rows} rows rendered — the sweep is not reaching the plan`);
});

// ——— The console and the strip above it are the same number ———
// He dialled 10.5 into the console; the set-plan strip two lines up kept
// showing the engine's opening bid of 10, because it read rxWeight first.
// Every display site must read the LIVE weight and fall back to the
// prescription, never the reverse. Source-level because the alternative is a
// DOM, and the rule is one character wide and easy to reintroduce.
await ok('no display site prefers the prescription over the weight actually dialled in', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const dir = new URL('../js/views/', import.meta.url);
  const files = ['../js/components.js', ...readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => `../js/views/${f}`)];
  for (const rel of files) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const bad = src.match(/rxWeight\s*\?\?\s*\w+\.weight/g);
    assert.equal(bad, null,
      `${rel}: reads ${bad?.[0]} — the strip would show the prescription while the console shows the edit`);
    const badReps = src.match(/rxReps\s*\?\?\s*\w+\.reps/g);
    assert.equal(badReps, null, `${rel}: reads ${badReps?.[0]} — same inversion on reps`);
  }
});

// ——— The "+N" chip is a promise the tap has to keep ———
// The world screen shows ONE notice with a "+N" chip for the rest. When the
// top notice was the proposals nudge, the tap jumped straight to the proposals
// sheet and the other notices never opened at all — so on 2026-08-14 the flag
// saying every load would be cut 20% the following Monday sat behind a chip
// that advertised it and a tap that went somewhere else. Source-level for the
// same reason as the test above: the alternative is a DOM, and the rule is one
// clause wide and easy to drop again.
await ok('the notice bar never swallows the other notices behind the program-change shortcut', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views/session.js', import.meta.url), 'utf8');
  const shortcut = src.match(/if \(([^)]*?)noticeList\[0\]\?\.k === 'program'([^)]*?)\)/);
  assert.ok(shortcut, 'the program-change shortcut moved or was renamed — re-point this test at it');
  assert.match(shortcut[1] + shortcut[2], /noticeList\.length === 1/,
    'the straight-to-the-changes jump must fire only when it is the ONLY notice; otherwise the tap must open the full list');
});

// ——— ONE TAP CHANGES ONE SET ———
// Reported from the gym on 2026-09-17: "when I change the weight on the first
// set, the weights of all future sets get changed to the same weight." It did.
// The edit cascaded to every later set that shared the edited set's weight,
// and a flat prescription — which is most of them — is every set. Moving the
// rest is now an explicit second tap, so this pins BOTH halves: the write
// touches one set, and the offer moves exactly the sets it named.
await ok('a weight edit writes the set it was given and no other', async () => {
  const { setWeight, spreadWeight, setNums } = await import('../js/views/session.js');
  // The flat card that started it: four sets all asking 50.
  const flat = { sets: [0, 1, 2, 3].map(() => ({ weight: 50, reps: 10, rxWeight: 50, rxReps: 10, done: false })) };
  const rest = setWeight(flat, 0, 47.5);
  assert.deepEqual(flat.sets.map((s) => s.weight), [47.5, 50, 50, 50],
    'editing set 1 moved sets he never touched');
  assert.equal(rest.length, 3, 'the offer should cover the three sets still asking 50');
  const moved = spreadWeight(flat, rest, 47.5);
  assert.equal(moved.length, 3);
  assert.deepEqual(flat.sets.map((s) => s.weight), [47.5, 47.5, 47.5, 47.5],
    'the explicit offer must move every set it named');

  // A ramp keeps its rungs, and a set already in the books is never rewritten.
  const ramp = { sets: [
    { weight: 45, reps: 10, rxWeight: 45, done: true },
    { weight: 50, reps: 10, rxWeight: 50 },
    { weight: 55, reps: 10, rxWeight: 55 },
    { weight: 60, reps: 10, rxWeight: 60, skipped: true },
  ] };
  const r2 = setWeight(ramp, 1, 52.5);
  assert.deepEqual(ramp.sets.map((s) => s.weight), [45, 52.5, 55, 60]);
  assert.deepEqual(r2.map((s) => s.weight), [55], 'a logged or skipped set is not on offer');
  // The card claims a range only when the numbers are consecutive: "sets 2–4"
  // over a 2-and-4 move names set 3 as moved when it was not.
  assert.equal(setNums([2]), '2');
  assert.equal(setNums([2, 3, 4]), '2–4');
  assert.equal(setNums([2, 4]), '2, 4');
  // Set 1 dialled to what set 2 already asks: nothing left to offer.
  const same = { sets: [{ weight: 50, rxWeight: 50, reps: 10 }, { weight: 60, rxWeight: 60, reps: 10 }] };
  assert.deepEqual(setWeight(same, 0, 60), [], 'a set already asking that weight is not an offer');
});

// ——— A PROGRAM CHANGE NEVER DELETES PERFORMED WORK ———
// Reported the same night: "when I accept a trainer suggestion, all my workout
// progress from the day is reset." Accepting called store.clearDraft() — every
// set logged that evening, deleted, with no confirm and no undo, and it fired
// even when he DECLINED everything because the clear sat outside the accepted
// branch. rebaseDraft rebuilds the night under the live plan instead.
await ok('accepting a program change keeps every logged set, even on a dropped lift', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const E = await import('../js/engine.js');
  const { rebaseDraft } = await import('../js/views/session.js');
  const read = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'));
  const signed = read('data/plan.json');
  const history = readdirSync(new URL('../data/history', import.meta.url))
    .filter((f) => f.endsWith('.json')).map((f) => read(`data/history/${f}`))
    .sort((a, b) => a.date.localeCompare(b.date));
  store.plan = signed;
  store.coach = null;
  store.setDecisions([]);
  store.replaceHistory(history);
  const type = signed.rotation[0];
  const slots = signed.sessions[type].exercises;

  // A night in progress: first lift half logged, second lift's opening set
  // dialled off the prescription, third lift carrying a note and no sets.
  const phaseInfo = E.phaseForDate(signed, '2026-09-17');
  const draft = {
    date: '2026-09-17', session_type: type, world: 'w1',
    phase: phaseInfo.phase?.id ?? null, week: phaseInfo.week,
    startedAt: 1_700_000_000_000, bodyweight: 214, notes: 'knee felt fine',
    exercises: slots.map((slot, i) => ({
      id: slot.id, name: slot.id, repMin: slot.repMin, repMax: slot.repMax,
      inc: 5, logNote: i === 2 ? 'cable frayed, used the other stack' : null,
      sets: [0, 1, 2].map((k) => ({
        weight: 100 + k * 10, reps: 10, rxWeight: 100 + k * 10, rxReps: 10,
        done: i === 0 && k < 2, at: i === 0 && k < 2 ? 1_700_000_000_000 + k : undefined,
      })),
    })),
  };
  // The second lift's opening set dialled by hand — his number, not the plan's.
  draft.exercises[1].sets[0].weight = 137.5;
  store.saveDraft(draft);

  // He accepts a change that DROPS the lift he has already worked, which is
  // the worst case for this: the program no longer asks for it and the old
  // code's rebuild had nowhere to put the two sets he had performed.
  // v88: the trainer drops it in a new program version; the app runs that.
  const live0 = store.livePlan();
  store.setProgram({
    version: 99, date: '2026-09-17', written_by: 'daily-training-brief',
    sessions: Object.fromEntries(Object.entries(live0.sessions).map(([k, s]) => [k, { name: s.name, exercises: s.exercises.filter((x) => !(k === type && x.id === slots[0].id)).map((x) => ({ ...x })) }])),
    changes: [{ version: 99, date: '2026-09-17', session: type, exercise: slots[0].id, kind: 'remove', before: { sets: slots[0].sets }, after: null, why: 'test fixture: dropped for the rebase test', evidence: [] }],
  });
  assert.ok(!store.livePlan().sessions[type].exercises.some((s) => s.id === slots[0].id),
    'the removal did not reach the live plan — re-point this test');

  const kept = rebaseDraft();
  const d = store.draft;
  assert.ok(d, 'the night must survive a program change');
  assert.equal(kept.sets, 2, 'both logged sets must be reported as kept');
  assert.equal(d.world, 'w1', 'a rebuild must not draw a new world mid-night');
  assert.equal(d.startedAt, 1_700_000_000_000, 'the night keeps its own start time');
  assert.equal(d.bodyweight, 214);
  assert.equal(d.notes, 'knee felt fine');

  const dropped = d.exercises.find((x) => x.id === slots[0].id);
  assert.ok(dropped, 'the dropped lift still carried logged work — it must stay on the card');
  assert.equal(dropped.sets.filter((s) => s.done).length, 2, 'his two logged sets are gone');
  assert.deepEqual(dropped.sets.filter((s) => s.done).map((s) => s.weight), [100, 110],
    'the logged weights must come across exactly as performed');
  assert.equal(dropped.sets.length, 2, 'what the program no longer asks for should not linger as an ask');

  const edited = d.exercises.find((x) => x.id === slots[1].id);
  assert.equal(edited.sets[0].weight, 137.5, 'a weight he dialled in was overwritten by the rebuild');
  const noted = d.exercises.find((x) => x.id === slots[2].id);
  assert.equal(noted.logNote, 'cable frayed, used the other stack', 'his note for the trainers was dropped');
  // Every logged set in the night, still there.
  assert.equal(
    d.exercises.reduce((t, x) => t + x.sets.filter((s) => s.done).length, 0), 2,
    'the night lost logged sets somewhere in the rebase',
  );
  store.setDecisions([]);
  store.clearDraft();
});

// 7 Dec review finding: a tonight-only swap whose sets were prefilled from the
// substitute's last visit looked untouched, so a rebase refilled them with the
// program lift's numbers under the substitute's name.
await ok('a rebase keeps a tonight-only swap and the substitute\'s numbers whole', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { rebaseDraft } = await import('../js/views/session.js');
  const read = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'));
  store.plan = read('data/plan.json');
  store.coach = null;
  store.setDecisions([]);
  store.setProgram(read('data/coach/program.json'));
  store.replaceHistory(readdirSync(new URL('../data/history', import.meta.url))
    .filter((f) => f.endsWith('.json')).map((f) => read(`data/history/${f}`)));
  store.saveSettings({ phaseOverride: null });
  const slots = store.livePlan().sessions.PullA.exercises;
  const row = slots.find((x) => x.id === 'seated-cable-row-wide');
  assert.ok(row, 'Pull A has no seated row any more — re-point this test');
  store.saveDraft({
    date: '2026-11-28', session_type: 'PullA', world: 'w1', phase: 'deload4', week: 1, startedAt: 1_700_000_000_000,
    exercises: slots.map((slot) => ({
      id: slot.id, name: slot.id, repMin: slot.repMin, repMax: slot.repMax, inc: 5,
      ...(slot.id === row.id ? { asTonight: 'Smith bent over row' } : {}),
      sets: Array.from({ length: slot.sets }, () => (slot.id === row.id
        ? { weight: 135, reps: 10, rxWeight: 135, rxReps: 10, done: false }
        : { weight: 50, reps: 10, rxWeight: 50, rxReps: 10, done: false })),
    })),
  });
  rebaseDraft();
  const x = store.draft.exercises.find((e) => e.id === row.id);
  assert.equal(x.asTonight, 'Smith bent over row');
  assert.ok(x.sets.every((q) => q.weight === 135), `the substitute's 135 was refilled: ${x.sets.map((q) => q.weight).join('/')}`);
});

// 2026-10-29, at the gym: Meso 3 was restarted on the calendar while Push A
// was open. The night had been built as a deload, so it showed deload numbers
// and would have banked as a deload night, which progression skips. The
// calendar moving under the night now rebases it, and so does a lock.
await ok('the phase moving under an open night rebases it and keeps every logged set', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const E = await import('../js/engine.js');
  const { rebaseDraft } = await import('../js/views/session.js');
  const read = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'));
  const plan = read('data/plan.json');
  store.plan = plan;
  store.coach = null;
  store.setDecisions([]);
  store.setProgram(read('data/coach/program.json'));
  store.replaceHistory(readdirSync(new URL('../data/history', import.meta.url))
    .filter((f) => f.endsWith('.json')).map((f) => read(`data/history/${f}`)));
  store.saveSettings({ phaseOverride: null });
  const slots = store.livePlan().sessions.PushA.exercises;
  // Built under the old calendar: a deload, two sets a lift, the incline done.
  const draft = {
    date: '2026-10-28', session_type: 'PushA', world: 'w1', phase: 'deload3', week: 1,
    startedAt: 1_700_000_000_000,
    exercises: slots.map((slot, i) => ({
      id: slot.id, name: slot.id, repMin: slot.repMin, repMax: slot.repMax, inc: 5,
      sets: [0, 1].map((k) => ({
        weight: i === 0 ? 160 : 100, reps: i === 0 ? 7 - k : 10, rxWeight: 130, rxReps: 6,
        done: i === 0, at: i === 0 ? 1_700_000_000_000 + k : undefined,
      })),
    })),
  };
  store.saveDraft(draft);
  const datePhase = E.phaseForDate(plan, '2026-10-28').phase;
  assert.equal(datePhase.id, 'meso3b', 'the calendar no longer restarts Meso 3 on 28 Oct — re-point this test');

  rebaseDraft();
  const d = store.draft;
  assert.equal(d.phase, 'meso3b', 'the night must take the phase now in force, or it banks as a deload');
  assert.equal(d.world, 'w1');
  const incline = d.exercises.find((x) => x.id === slots[0].id);
  assert.deepEqual(incline.sets.filter((s) => s.done).map((s) => `${s.weight}x${s.reps}`), ['160x7', '160x6'],
    'the incline sets he logged must come across exactly as performed');
  assert.equal(incline.sets.length, slots[0].sets, 'the sets still owed must take the build count, not the deload count');
  const owed = d.exercises.find((x) => x.id === slots[1].id);
  assert.equal(owed.sets.length, slots[1].sets, 'an untouched lift must be rebuilt at the build count');

  // The two callers: ensureDraft on a phase mismatch, and the phase lock.
  const session = readFileSync(new URL('../js/views/session.js', import.meta.url), 'utf8');
  assert.match(session, /\(d\.phase \?\? null\) !== datePhase \|\| \(d\.coachApplied \?\? null\) !== coachApplies\(d\.date, dateInfo\)\)\) \{\s*rebaseDraft\(\);/,
    'ensureDraft no longer rebases a night whose phase, or whose trainer numbers, no longer apply');
  const planSrc = readFileSync(new URL('../js/views/plan.js', import.meta.url), 'utf8');
  const lock = planSrc.slice(planSrc.indexOf('function applyPhaseOverride'), planSrc.indexOf('export function dayOverrideSheet'));
  assert.match(lock, /rebaseDraft\(\)/, 'a phase lock must rebase tonight');
  assert.equal(lock.match(/rebuildTonight\(\)|clearDraft\(\)/g), null, 'a phase lock is deleting tonight again');
  store.setProgram(null);
  store.clearDraft();
});

// 2026-10-28: a toast ("Rest alerts are blocked…") sat over the dock's finish
// button. Toasts were click-through, so the tap meant to dismiss it pressed
// Finish, and the confirm sheet's Finish sat under the same spot: two taps on a
// toast banked a night with one lift in it. Reproduced in Chromium at 400x889.
await ok('a toast never passes a tap to the button under it, and Finish never lands under the same thumb', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const toastRule = css.slice(css.indexOf('\n.toast {'), css.indexOf('}', css.indexOf('\n.toast {')));
  assert.match(toastRule, /pointer-events:\s*auto/, 'toasts are click-through again: a tap on one presses what is underneath');
  const comp = readFileSync(new URL('../js/components.js', import.meta.url), 'utf8');
  const fn = comp.slice(comp.indexOf('export function toast'), comp.indexOf('// ——— Cooldown'));
  assert.match(fn, /el\.addEventListener\('click'/, 'a tap on a toast must dismiss it');
  const src = readFileSync(new URL('../js/views/session.js', import.meta.url), 'utf8');
  const sheet = src.slice(src.indexOf('function finishSheet'), src.indexOf('function finishSession'));
  assert.ok(sheet.indexOf('id="fs-back"') > 0 && sheet.indexOf('id="fs-back"') < sheet.indexOf('id="fs-go"'),
    'Keep lifting must come before Finish, so a repeated tap on the finish spot keeps the night open');
});

// A reopened night is him editing an entry already banked. Its acts came from
// that entry, not from the program, so a change accepted today must not
// rewrite what he did last week — and the message must not claim it landed in
// a card it never touched.
await ok('a change accepted while editing a past night leaves that night alone', async () => {
  const { readFileSync } = await import('node:fs');
  const { rebaseDraft } = await import('../js/views/session.js');
  const read = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'));
  store.plan = read('data/plan.json');
  store.setDecisions([]);
  store.program = null;
  const reopened = {
    date: '2026-09-13', session_type: store.plan.rotation[0], world: 'w1', reopened: true,
    exercises: [{ id: 'nothing-in-the-plan', name: 'X', inc: 5, sets: [{ weight: 90, reps: 9, done: true }] }],
  };
  store.saveDraft(reopened);
  const out = rebaseDraft();
  assert.deepEqual(out, { held: true }, 'a reopened night must be reported as held, not rebased');
  assert.deepEqual(store.draft, reopened, 'the reopened night was modified');
  store.clearDraft();
});

// ——— The note line is a receipt, not an echo ———
// "The app shows me my note from the prior session. Useless. I'm writing the
// note for the trainer." So the card reports what happened to the note. The
// claim has to be earned: only the review whose stated coverage reaches that
// date may be said to have read it.
await ok('the card reports where a note went and never claims an unread review', async () => {
  const { noteReceipt } = await import('../js/views/session.js');
  store.coach = { date: '2026-09-17', reviewed_through: '2026-09-15' };
  const read = noteReceipt('2026-09-13');
  assert.match(read, /was in the review/, 'a note the panel demonstrably read should say so');
  const unread = noteReceipt('2026-09-16');
  assert.match(unread, /no review has read it yet/,
    'a note dated after the review’s own coverage must not be claimed as reviewed');
  store.coach = null;
  assert.match(noteReceipt('2026-09-16'), /saved with that session/,
    'with no packet at all the line must claim nothing about a review');
  // And none of the three quotes the note back at him.
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views/session.js', import.meta.url), 'utf8');
  assert.equal(src.match(/prevNote\.text/g), null,
    'the lift card is echoing the note text again — it goes to the trainers, the Atlas holds the text');
});

// The decision path must never reach for clearDraft again. Source-level on
// purpose: the alternative is driving a sheet through a DOM, and the rule is
// one call wide — exactly the size of thing that gets re-added by a later
// edit that "rebuilds tonight under the new program".
await ok('a new program version landing mid-night rebases the draft and never deletes it', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views/session.js', import.meta.url), 'utf8');
  const start = src.indexOf('A NEW PROGRAM VERSION landing');
  const end = src.indexOf('const fresh = buildDraft(today, d.session_type, phaseInfo, d.world ?? null);');
  assert.ok(start > 0 && end > start, 'the program-version branch of ensureDraft moved — re-point this test at it');
  const branch = src.slice(start, end);
  assert.equal(branch.match(/store\.clearDraft\(\)/g), null,
    'ensureDraft is clearing the draft on a program change again — it must rebase the night, not delete it');
  assert.match(branch, /rebaseDraft\(\)/, 'a touched draft must be rebased when the program version moves');
  assert.match(branch, /programVersion/, 'the branch must key on the program version, not on the review stamp');
  // and the old Yes/No path is really gone
  assert.throws(() => readFileSync(new URL('../js/proposals.js', import.meta.url)), 'js/proposals.js is back');
  const plan = readFileSync(new URL('../js/views/plan.js', import.meta.url), 'utf8');
  assert.equal(plan.indexOf('openProposals'), -1, 'the proposals sheet is back in Mission Control');
});

// ——— THE PRINTOUT THE TRAINER READS ———
// Raised 2026-09-17: "a trainer needs to be thinking holistically about all
// my progress, not just 3 sets of data." Raised again 2026-10-13: the panel
// adjusted exercises in isolation, set counts crept, the lifts never changed.
// There are no slices any more. One file carries the whole history, every
// lift's trajectory, every muscle's planned-vs-done week, the program's own
// change log, and the show countdown — and this test pins each of those so a
// window or a sliver cannot be quietly put back.
await ok('the dossier is the whole printout: every lift, every muscle, every night, the program and its history', async () => {
  const { execFileSync } = await import('node:child_process');
  const { readFileSync, readdirSync } = await import('node:fs');
  const root = new URL('..', import.meta.url).pathname;
  const d = JSON.parse(execFileSync(process.execPath, [`${root}scripts/coach-dossier.mjs`], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }));
  const E = await import('../js/engine.js');

  // NO WINDOW: every night on disk, oldest first.
  const onDisk = readdirSync(new URL('../data/history', import.meta.url)).filter((f) => f.endsWith('.json')).length;
  assert.equal(d.entries?.length, onDisk, `${d.entries?.length} of ${onDisk} logged nights — a window was put back`);
  assert.ok(d.entries[0].date < d.entries[d.entries.length - 1].date, 'entries are not oldest-first');
  assert.ok(Array.isArray(d.layoffs) && d.layoffs.some((g) => g.days > 100), 'the 136-day break in the log is not being reported');
  const notesOnDisk = readdirSync(new URL('../data/history', import.meta.url))
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(new URL(`../data/history/${f}`, import.meta.url), 'utf8')))
    .reduce((t, e) => t + (e.notes ? 1 : 0) + (e.exercises ?? []).filter((x) => x.note).length, 0);
  assert.equal(d.notes_all?.length, notesOnDisk, `${d.notes_all?.length} of ${notesOnDisk} notes he has written`);

  // EVERY lift in the program, not just tonight's, with its whole trajectory.
  const programLifts = new Set(Object.values(d.program.sessions).flatMap((s) => (s.exercises ?? []).map((line) => String(line).split(' ')[0])));
  assert.ok(programLifts.size >= 30, 'the program listing lost its lifts');
  for (const id of programLifts) {
    const l = d.lifts[id];
    assert.ok(l, `${id}: in the program but absent from lifts{}`);
    assert.ok(Array.isArray(l.trajectory), `${id}: no trajectory`);
    const dates = l.trajectory.map((v) => v.date);
    assert.deepEqual([...dates].sort(), dates, `${id}: trajectory is not in chronological order`);
    // one row per night-and-day: a lift done on two days of one date (two
    // sessions logged on 2026-01-10) is two visits, the same visit never twice
    const keys = l.trajectory.map((v) => `${v.date}:${v.session}`);
    assert.equal(new Set(keys).size, keys.length, `${id}: a visit appears twice`);
    assert.ok(['progressing', 'holding', 'stalled', 'regressing', 'new', 'unlogged', 'mixed'].includes(l.trend_last5), `${id}: trend "${l.trend_last5}"`);
    if (l.trajectory.length) {
      assert.ok(l.all_time_best?.date, `${id}: an all-time best with no night attached is not checkable`);
      if (!l.bodyweight) {
        const tops = l.trajectory.map((v) => Number(String(v.top ?? '').split('×')[0]) || 0);
        assert.equal(l.all_time_best.weight, Math.max(...tops), `${id}: all_time_best disagrees with the trajectory it was read from`);
      }
      assert.ok(l.compliance_last6 && l.compliance_last6.visits <= 6, `${id}: compliance missing`);
    }
    assert.ok(Array.isArray(l.in) && l.in.length, `${id}: does not say which days it is on`);
  }

  // EVERY muscle, planned against done, and the planned figure is the engine's.
  assert.deepEqual(Object.keys(d.muscle_week.planned), E.MUSCLES, 'the muscle table must carry every muscle');
  assert.deepEqual(Object.keys(d.muscle_week.avg_4wk_done), E.MUSCLES);
  const weeks = Object.keys(d.muscle_week.weeks);
  assert.ok(weeks.length >= 4 && weeks.length <= 8, `${weeks.length} weeks in the muscle table — expected the last eight`);
  assert.deepEqual([...weeks].sort(), weeks, 'muscle weeks are not in order');

  // The program and its history, with ages, plus the show and the phase.
  assert.ok(Number.isInteger(d.program.version), 'the dossier must say which program version it describes');
  assert.ok(Array.isArray(d.program.changes) && d.program.changes.length, 'the program history is missing');
  assert.ok(d.program.changes.every((c) => Number.isInteger(c.age_days)), 'every change needs its age');
  assert.ok(d.show && Number.isInteger(d.show.days_away), 'the show countdown is missing');
  assert.ok(d.phase?.id, 'the phase is missing');
  assert.ok(d.catalogue && Object.keys(d.catalogue).length >= 37, 'the catalogue is missing — the trainer cannot rotate lifts it cannot see');

  // Tonight's slots keep the app's own number: declining to override MEANS
  // that number draws the card.
  assert.ok(d.next_session_slots.length && d.next_session_slots.every((s) => 'appWillPrescribe' in s));
  // and the old slices are refused, not silently served
  assert.throws(() => execFileSync(process.execPath, [`${root}scripts/coach-dossier.mjs`, '--slice=program'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
});

// ——— 2026-11-17 audit: the trainer's new tools ———
await ok('every note he writes is owed an answer: the window since the last packet, plus anything left open', async () => {
  const L = await import('./coach-ledger.mjs');
  const h = [
    { date: '2026-11-10', session_type: 'PullA', exercises: [{ id: 'seated-cable-row-wide', note: 'Does the science support any of your set counts?', sets: [] }] },
    { date: '2026-11-15', session_type: 'PushA', notes: 'tired', exercises: [{ id: 'chest-dip', note: 'Is it deliberate?', sets: [] }, { id: 'x', sets: [] }] },
    { date: '2026-11-16', session_type: 'PullA', supplemental: true, exercises: [] },
  ];
  // a packet from before answers[] existed: the ledger sweeps from the New York block
  const fromStart = L.notesToAnswer(h, { date: '2026-11-16', reviewed_through: '2026-11-15' }, '2026-11-17');
  assert.deepEqual(fromStart.map((n) => n.key), ['2026-11-10:seated-cable-row-wide', '2026-11-15:chest-dip', '2026-11-15:session']);
  // a packet that answered through the 14th owes only what came after, plus its open items
  const prev = { date: '2026-11-15', reviewed_through: '2026-11-14', answers: [
    { key: '2026-11-10:seated-cable-row-wide', date: '2026-11-10', scope: 'seated-cable-row-wide', note: 'Does the science support any of your set counts?', status: 'open' },
  ] };
  const owed = L.notesToAnswer(h, prev, '2026-11-17');
  assert.deepEqual(owed.map((n) => n.key), ['2026-11-10:seated-cable-row-wide', '2026-11-15:chest-dip', '2026-11-15:session'], 'an open answer is carried until it is closed');
  assert.equal(owed.find((n) => n.key.startsWith('2026-11-10')).carried_from, '2026-11-15');
  const closed = L.notesToAnswer(h, { ...prev, answers: [{ ...prev.answers[0], status: 'answered' }] }, '2026-11-17');
  assert.ok(!closed.some((n) => n.key.startsWith('2026-11-10')), 'an answered note is not owed again');
});

await ok('prep facts: weeks out, the prep phase, and how stale the bodyweight is', async () => {
  const L = await import('./coach-ledger.mjs');
  const plan = { show: { date: '2027-03-01' }, phases: [{ id: 'prep', type: 'prep', start: '2026-12-09', end: '2027-03-31', note: 'Placeholder — detailed programming comes at Assessment.' }] };
  const f = L.prepFacts(plan, [{ date: '2026-08-23', bodyweight: 207 }, { date: '2026-11-16' }], '2026-11-17');
  assert.equal(f.days_away, 104);
  assert.equal(f.weeks_out, 14);
  assert.equal(f.prep_weeks_before_show, 11);
  assert.equal(f.days_until_prep, 22);
  assert.equal(f.prep_is_placeholder, true);
  assert.deepEqual(f.bodyweight_last, { date: '2026-08-23', lb: 207, when: 'night' });
  assert.equal(f.days_since_bodyweight, 86);
  assert.equal(f.bodyweights_last_8wk, 0);
  // a morning weigh-in in the day log is a bodyweight too (2026-12-08 review)
  const g = L.prepFacts(plan, [{ date: '2026-08-23', bodyweight: 207 }], '2026-11-17', { '2026-11-16': { date: '2026-11-16', weight: 204.6 } });
  assert.deepEqual(g.bodyweight_last, { date: '2026-11-16', lb: 204.6, when: 'morning' });
  assert.equal(g.days_since_bodyweight, 1);
  assert.equal(f.in_window, true);
  assert.equal(L.prepFacts({ phases: [] }, [], '2026-11-17'), null, 'no show, no prep facts');
});

await ok('the card never shows one movement twice: the 31 October two-dips card is caught', async () => {
  const L = await import('./coach-ledger.mjs');
  const plan = {
    sessions: { PushB: { exercises: [{ id: 'db-shoulder-press' }, { id: 'assisted-dips' }, { id: 'overhead-cable-triceps' }, { id: 'db-curl' }, { id: 'cable-hammer-curl' }] } },
    exercises: { 'db-shoulder-press': { name: 'DB Shoulder Press' }, 'assisted-dips': { name: 'Assisted Dips' }, 'overhead-cable-triceps': { name: 'Overhead Cable Triceps' }, 'db-curl': { name: 'DB Curl' }, 'cable-hammer-curl': { name: 'Cable Hammer Curl' } },
  };
  const h = [
    { date: '2026-10-28', gym: 'NYC', session_type: 'PushB', exercises: [{ id: 'overhead-cable-triceps', as: 'Dips', sets: [{ weight: 0, reps: 10 }] }] },
    { date: '2026-10-12', gym: 'Chennai', session_type: 'PushB', exercises: [{ id: 'assisted-dips', as: 'Bench dips', sets: [{ weight: 0, reps: 17 }] }] },
  ];
  const names = L.cardNames(plan, h, 'PushB');
  // Since 7 Dec a swap is tonight-only unless kept: the card shows the
  // program's lift, and the last substitute is reported for the trainer.
  const oct = names.find((n) => n.id === 'overhead-cable-triceps');
  assert.equal(oct.shown, 'Overhead Cable Triceps');
  assert.equal(oct.last_as, 'Dips');
  assert.equal(names.find((n) => n.id === 'assisted-dips').shown, 'Assisted Dips');
  assert.equal(L.duplicateMovements(names).length, 0, 'a one-night substitute no longer makes a duplicate');
  // a swap he KEPT (banked with as_kept) is what the next card shows, so it
  // still counts for duplicates
  const keptH = [{ ...h[0], exercises: [{ ...h[0].exercises[0], as_kept: true }] }, h[1]];
  const kn = L.cardNames(plan, keptH, 'PushB');
  assert.equal(kn.find((n) => n.id === 'overhead-cable-triceps').shown, 'Dips');
  assert.equal(L.duplicateMovements(kn).length, 1, 'a kept "Dips" beside Assisted Dips is caught');
  // the real 31 October card: two dip lifts IN THE PROGRAM is still caught
  const two = { ...plan, sessions: { PushB: { exercises: [{ id: 'assisted-dips' }, { id: 'chest-dip' }, { id: 'db-curl' }, { id: 'cable-hammer-curl' }] } },
    exercises: { ...plan.exercises, 'chest-dip': { name: 'Chest Dip' } } };
  const d = L.duplicateMovements(L.cardNames(two, h, 'PushB'));
  assert.equal(d.length, 1);
  assert.deepEqual([d[0].a.id, d[0].b.id].sort(), ['assisted-dips', 'chest-dip']);
  // two curls in one day are a normal design, not a duplicate
  assert.ok(!d.some((x) => x.a.id === 'db-curl' || x.b.id === 'db-curl'));
});

await ok('the dossier carries the new tools: direct sets, the notes owed, prep, card names, app bugs, gym facts', async () => {
  const { execFileSync } = await import('node:child_process');
  const root = new URL('..', import.meta.url).pathname;
  const d = JSON.parse(execFileSync(process.execPath, [`${root}scripts/coach-dossier.mjs`], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }));
  const E = await import('../js/engine.js');
  assert.deepEqual(Object.keys(d.muscle_week.planned_direct), E.MUSCLES);
  assert.ok(Array.isArray(d.notes_to_answer) && d.notes_to_answer.every((x) => /^\d{4}-\d{2}-\d{2}:/.test(x.key) && x.note));
  assert.ok(d.prep && Number.isInteger(d.prep.weeks_out) && 'days_since_bodyweight' in d.prep);
  assert.ok(Array.isArray(d.tonight_card_names) && d.tonight_card_names.length === d.next_session_slots.length);
  assert.ok(Array.isArray(d.tonight_duplicate_movements));
  assert.ok(Array.isArray(d.app_bugs));
  assert.ok(d.gym_facts && typeof d.gym_facts === 'object');
  assert.ok(d.body && Array.isArray(d.body.weigh_ins) && Array.isArray(d.body.steps) && Array.isArray(d.body.cardio) && 'prescribed' in d.body && d.body.trend, 'the day log reaches the trainer');
});

await ok('the day log: a weigh-in and steps queue to data/body/<date>.json, merge, clear with null, and a pull never overwrites a queued day', async () => {
  const body = await import('../js/body.js');
  store.queue = []; store.days = {};
  store.upsertDay('2026-12-09', { weight: 205.4, weighed_at: 1 });
  store.upsertDay('2026-12-09', { steps: 8200 });
  assert.deepEqual(store.days['2026-12-09'], { date: '2026-12-09', weight: 205.4, weighed_at: 1, steps: 8200 });
  const q = store.queue.filter((x) => x.path === 'data/body/2026-12-09.json');
  assert.equal(q.length, 1, 'one queued write per day, the newest');
  assert.equal(q[0].content.steps, 8200);
  store.upsertDay('2026-12-09', { steps: null });
  assert.equal('steps' in store.days['2026-12-09'], false);
  assert.equal(JSON.parse(localStorage.getItem('p3.days'))['2026-12-09'].weight, 205.4, 'persisted locally');
  // a pull that lists the same day with an older body leaves the queued one alone
  store.settings.token = 't';
  fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/contents/data/body?')) return resJson([{ name: '2026-12-09.json', sha: 'old' }, { name: '2026-12-08.json', sha: 's8' }]);
    if (u.includes('/contents/data/body/2026-12-08.json')) return resJson({ sha: 's8', content: b64({ date: '2026-12-08', weight: 206.0 }) });
    if (u.includes('/contents/data/body/2026-12-09.json')) return resJson({ sha: 'old', content: b64({ date: '2026-12-09', weight: 199 }) });
    if (u.includes('/contents/data/history?')) return resJson([]);
    return resJson({}, 404);
  };
  await pullRemote();
  assert.equal(store.days['2026-12-09'].weight, 205.4, 'queued local day wins');
  assert.equal(store.days['2026-12-08'].weight, 206.0, 'a new remote day arrives');
  store.settings.token = ''; fetchImpl = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
  store.queue = [];
  // the trend reads the weekly average, not one morning
  const days = { a: { date: '2026-12-01', weight: 208 }, b: { date: '2026-12-03', weight: 207 }, c: { date: '2026-12-08', weight: 206 }, d: { date: '2026-12-09', weight: 205 } };
  const t = body.bodyTrend(days, '2026-12-09');
  assert.equal(t.avg7, 206); assert.equal(t.prev7, 208); assert.equal(t.change, -2); assert.equal(t.n7, 3);
  // conditioning: shown as written, unreadable parts dropped, nothing invented
  assert.equal(body.normalizeConditioning(null), null);
  assert.equal(body.normalizeConditioning({ cardio: [{ minutes: 20 }] }), null);
  const c = body.normalizeConditioning({ steps_per_day: 8000, cardio: [{ what: 'Incline walk', minutes: 30, per_week: 3 }] });
  assert.equal(c.steps_per_day, 8000); assert.equal(c.cardio[0].what, 'Incline walk');
  const cw = body.cardioWeek([{ date: '2026-12-08', supplemental: true, conditioning: { mins: 30 } }, { date: '2026-12-01', supplemental: true, conditioning: { mins: 20 } }], '2026-12-09');
  assert.deepEqual([cw.sessions, cw.minutes], [1, 30]);
});

await ok('2026-12-08 review fixes: day merge across devices, cited weigh-ins/steps/cardio, a change reaching a muscle, cardio in a workout, the newest bodyweight', async () => {
  const body = await import('../js/body.js');
  const L = await import('./coach-ledger.mjs');
  const G = await import('../js/github.js');
  // a second device's steps never erase the first device's weight; a field
  // cleared here stays cleared
  assert.deepEqual(G.mergeDayFile({ date: 'd', weight: 205.4 }, { date: 'd', steps: 9000 }, []), { date: 'd', weight: 205.4, steps: 9000 });
  assert.deepEqual(G.mergeDayFile({ date: 'd', weight: 205.4, steps: 1 }, { date: 'd', weight: 205.4 }, ['steps']), { date: 'd', weight: 205.4 });
  store.queue = []; store.days = {}; store.remoteIndex = {};
  store.upsertDay('2026-12-10', { steps: 9000 });
  store.settings.token = 't';
  let put = null;
  fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'PUT') { put = JSON.parse(Buffer.from(JSON.parse(opts.body).content, 'base64').toString()); return resJson({ content: { sha: 'new' } }); }
    if (u.includes('/contents/data/body/2026-12-10.json')) return resJson({ sha: 'other', content: b64({ date: '2026-12-10', weight: 204.8 }) });
    return resJson({}, 404);
  };
  await flushQueue({ force: true });
  assert.deepEqual(put, { date: '2026-12-10', steps: 9000, weight: 204.8 }, 'the upload keeps the weight another device wrote');
  assert.equal(store.days['2026-12-10'].weight, 204.8, 'and this phone now shows it');
  store.upsertDay('2026-12-10', { steps: null });
  assert.deepEqual(store.queue.find((q) => q.path === 'data/body/2026-12-10.json').cleared, ['steps']);
  store.upsertDay('2026-12-10', { steps: 100 });
  assert.deepEqual(store.queue.find((q) => q.path === 'data/body/2026-12-10.json').cleared, [], 'set again = no longer cleared');
  store.settings.token = ''; store.queue = []; fetchImpl = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
  // citations: a morning weigh-in, steps and cardio on a day with no lifting night
  const history = [{ date: '2026-12-09', session_type: 'cardio', supplemental: true, conditioning: { mins: 30 }, exercises: [] }];
  const days = { '2026-12-09': { date: '2026-12-09', weight: 205, steps: 8000 } };
  for (const c of ['2026-12-09:bodyweight', '2026-12-09:steps', '2026-12-09:cardio']) assert.equal(L.citationProblem(c, { history, days, catalogue: {} }), null, c);
  assert.match(L.citationProblem('2026-12-08:steps', { history, days, catalogue: {} }), /none were logged/);
  assert.match(L.citationProblem('2026-12-08:bodyweight', { history, days, catalogue: {} }), /no logged session/);
  // a change reaches a muscle through the week's shape or a whole new day
  const plan = { exercises: { 'db-press': { muscles: { primary: ['chest'] } }, curl: { muscles: { primary: ['biceps'] } } }, sessions: { Chest2: { exercises: [{ id: 'db-press' }] } } };
  assert.equal(L.changeTouchesMuscle(plan, { kind: 'sessions_per_week' }, 'chest'), true);
  assert.equal(L.changeTouchesMuscle(plan, { kind: 'add', session: 'Chest2' }, 'chest'), true);
  assert.equal(L.changeTouchesMuscle(plan, { kind: 'add', session: 'Chest2' }, 'biceps'), false);
  assert.equal(L.changeTouchesMuscle(plan, { kind: 'sets', exercise: 'curl' }, 'chest'), false);
  // cardio the trainer delivers as a slot inside a lifting night counts
  const rx = body.normalizeConditioning({ cardio: [{ what: 'Incline walk', per_week: 3, exercise: 'incline-walk' }] });
  const cw = body.cardioWeek([{ date: '2026-12-09', session_type: 'LegsA', exercises: [{ id: 'incline-walk', repUnit: 'min', sets: [{ weight: 0, reps: 20 }] }] }], '2026-12-09', rx, { minuteSlots: new Set(['incline-walk']) });
  assert.deepEqual([cw.sessions, cw.minutes], [1, 20]);
  // the newest bodyweight of either kind
  assert.deepEqual(body.lastBodyweight([{ date: '2026-08-23', bodyweight: 207 }], { x: { date: '2026-12-09', weight: 205.2 } }), { date: '2026-12-09', lb: 205.2, when: 'morning' });
  assert.deepEqual(body.lastBodyweight([{ date: '2026-08-23', bodyweight: 207 }], {}), { date: '2026-08-23', lb: 207, when: 'night' });
});

console.log(`\n${n} app tests passed`);
