'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const engine = require('../usage-engine.js');
const I = engine._internal;

const FIXTURES = path.join(__dirname, 'fixtures');
const ROOTS = {
  claude: path.join(FIXTURES, 'claude'),
  codex: path.join(FIXTURES, 'codex'),
  grok: path.join(FIXTURES, 'grok'),
};
const MISSING = {
  claude: path.join(FIXTURES, 'no-claude'),
  codex: path.join(FIXTURES, 'no-codex'),
  grok: path.join(FIXTURES, 'no-grok'),
};
// Pinned clock: 2026-11-11 17:00 UTC.
const NOW = Date.parse('2026-11-11T17:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const WINDOW_IDS = ['5m', '15m', '30m', '1h', '4h', '8h', '1d', '1w'];

function fixtureRun(extra = {}) {
  return engine.run({ now: NOW, cachePath: null, roots: ROOTS, ...extra });
}

function windowOf(snapshot, provider, id) {
  return snapshot.providers[provider].windows.find((w) => w.id === id);
}

function tempDir(name) {
  const dir = path.join(__dirname, `.tmp-${name}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Checks the snapshot contract: exact keys, types, and the arithmetic the mod relies on.
function validateSnapshot(s) {
  const keys = (o, expected, where) => assert.deepEqual(Object.keys(o).sort(), [...expected].sort(), `keys of ${where}`);
  const isInt = (v) => Number.isInteger(v) && v >= 0;
  const isIso = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v);
  keys(s, ['schema', 'generatedAt', 'weekStart', 'providers', 'errors'], 'snapshot');
  assert.equal(s.schema, 1);
  assert.ok(isIso(s.generatedAt));
  assert.ok(s.weekStart === 'mon' || s.weekStart === 'sun');
  keys(s.providers, ['claude', 'codex', 'grok'], 'providers');
  assert.ok(Array.isArray(s.errors));
  for (const e of s.errors) {
    keys(e, ['provider', 'message'], 'error');
    assert.equal(typeof e.message, 'string');
  }
  for (const id of ['claude', 'codex', 'grok']) {
    const p = s.providers[id];
    keys(p, ['id', 'label', 'available', 'newestEventAt', 'windows', 'weekly', 'limits', 'diagnostics'], id);
    assert.equal(p.id, id);
    assert.equal(typeof p.label, 'string');
    assert.equal(typeof p.available, 'boolean');
    assert.ok(p.newestEventAt === null || isIso(p.newestEventAt));
    assert.deepEqual(p.windows.map((w) => w.id), WINDOW_IDS);
    for (const w of p.windows) {
      keys(w, ['id', 'label', 'bucketMs', 'count', 'start', 'end', 'tokens', 'total', 'excludingCacheReads', 'events', 'buckets'], `${id} ${w.id}`);
      keys(w.tokens, ['fresh', 'cacheWrite', 'cacheRead', 'output'], `${id} ${w.id} tokens`);
      for (const v of Object.values(w.tokens)) assert.ok(isInt(v));
      assert.ok(isInt(w.total) && isInt(w.excludingCacheReads) && isInt(w.events));
      assert.ok(isIso(w.start) && isIso(w.end));
      assert.equal(w.buckets.length, w.count);
      for (const b of w.buckets) {
        keys(b, ['start', 'total', 'excludingCacheReads'], `${id} ${w.id} bucket`);
        assert.ok(isIso(b.start) && isInt(b.total) && isInt(b.excludingCacheReads));
      }
      assert.equal(w.buckets.reduce((a, b) => a + b.total, 0), w.total);
      assert.equal(w.total, Object.values(w.tokens).reduce((a, v) => a + v, 0));
      assert.equal(w.excludingCacheReads, w.total - w.tokens.cacheRead);
    }
    keys(p.weekly, ['rolling', 'calendar'], `${id} weekly`);
    const r = p.weekly.rolling;
    keys(r, ['source', 'anchorAt', 'resetAt', 'active', 'stale', 'tokens', 'total', 'excludingCacheReads', 'events'], `${id} rolling`);
    assert.ok(r.source === 'provider' || r.source === 'inferred');
    assert.equal(typeof r.active, 'boolean');
    assert.equal(typeof r.stale, 'boolean');
    keys(p.weekly.calendar, ['startAt', 'endAt', 'tokens', 'total', 'excludingCacheReads', 'events'], `${id} calendar`);
    if (p.limits !== null) {
      keys(p.limits, ['observedAt', 'stale', 'planType', 'primary', 'secondary'], `${id} limits`);
      for (const k of ['primary', 'secondary']) {
        const win = p.limits[k];
        if (win !== null) {
          keys(win, ['usedPercent', 'windowMinutes', 'resetsAt'], `${id} limits ${k}`);
          assert.equal(typeof win.usedPercent, 'number');
        }
      }
    }
    keys(p.diagnostics, ['files', 'bytes', 'linesRead', 'usageRecords', 'duplicatesSkipped', 'parseErrors', 'eventsKept', 'timeSource', 'notes'], `${id} diagnostics`);
    assert.ok(['exact', 'approx'].includes(p.diagnostics.timeSource));
    assert.ok(p.diagnostics.notes.every((n) => typeof n === 'string'));
  }
}

// ---- windows and buckets ---------------------------------------------------

test('bucket alignment: sub-day buckets sit on the epoch grid and the last one is the current bucket', () => {
  const now = Date.UTC(2026, 10, 11, 17, 3, 30, 250);
  for (const spec of engine.WINDOWS.filter((w) => !w.calendarDay)) {
    const b = I.windowBounds(spec, now);
    assert.equal(b.starts.length, spec.count, spec.id);
    for (const s of b.starts) assert.equal(s % spec.bucketMs, 0, `${spec.id} start is on the grid`);
    for (let i = 1; i < b.starts.length; i++) {
      assert.equal(b.starts[i] - b.starts[i - 1], spec.bucketMs, spec.id);
    }
    const last = spec.count - 1;
    assert.ok(b.starts[last] <= now && now < b.ends[last], `${spec.id}: last bucket holds now`);
    assert.equal(b.start, b.starts[0]);
  }
});

test('bucket alignment: the 1w buckets are local calendar days starting at local midnight', () => {
  const spec = engine.WINDOWS.find((w) => w.id === '1w');
  const now = new Date(2026, 10, 11, 23, 30).getTime();
  const b = I.windowBounds(spec, now);
  const d = new Date(now);
  for (let i = 0; i < 7; i++) {
    const back = 6 - i;
    assert.equal(b.starts[i], new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime());
    assert.equal(b.ends[i], new Date(d.getFullYear(), d.getMonth(), d.getDate() - back + 1).getTime());
  }
  assert.equal(b.starts[6], new Date(2026, 10, 11).getTime());
});

test('window sums: events land in the bucket that holds their timestamp, the start is inclusive', () => {
  const spec = engine.WINDOWS.find((w) => w.id === '5m');
  const now = Date.UTC(2026, 10, 11, 17, 0, 30, 0);
  const oldest = I.windowBounds(spec, now).start; // 16:56:00
  const ev = (t, f, w, r, o) => ({ t, f, w, r, o });
  const events = [
    ev(oldest - 1, 1000, 0, 0, 0), // one ms before the window: excluded
    ev(oldest, 1, 0, 0, 0), // the oldest bucket's start: bucket 0
    ev(Date.UTC(2026, 10, 11, 16, 57, 59, 999), 0, 2, 0, 0), // bucket 1
    ev(now, 0, 0, 3, 4), // exactly now: the current bucket
  ];
  const w = I.windowOut(spec, events, now);
  assert.equal(w.events, 3);
  assert.deepEqual(w.buckets.map((b) => b.total), [1, 2, 0, 0, 7]);
  assert.deepEqual(w.tokens, { fresh: 1, cacheWrite: 2, cacheRead: 3, output: 4 });
  assert.equal(w.total, 10);
  assert.equal(w.excludingCacheReads, 7);
  assert.equal(w.buckets.reduce((a, b) => a + b.total, 0), w.total);
});

// ---- dedupe and Codex deltas -----------------------------------------------

test('dedupe: a message.id counts once across lines and files; differing copies merge field-wise', () => {
  const r = I.dedupeClaude([
    { t: 2000, f: 1, w: 0, r: 0, o: 9, k: 'a' },
    { t: 1000, f: 1, w: 0, r: 0, o: 3, k: 'a' }, // earlier copy with a partial output count
    { t: 1500, f: 5, w: 0, r: 0, o: 0, k: 'b' },
    { t: 1600, f: 2, w: 0, r: 0, o: 0 }, // no key: kept as its own event
  ]);
  assert.equal(r.duplicates, 1);
  assert.equal(r.differing, 1);
  assert.equal(r.events.length, 3);
  const a = r.events.find((e) => e.t === 1000);
  assert.equal(a.o, 9);
  assert.equal(a.f, 1);
});

test('Codex: deltas of the cumulative total; a lower total is a new baseline; per-file sums match', () => {
  const cx = { last: null, retiredT: 0, normT: 0, resets: 0, lim: null };
  const reading = (I_, C, W, O, T) => ({ I: I_, C, W, O, T });
  assert.deepEqual(I.advanceCodex(cx, reading(100, 40, 10, 20, 120)), { f: 50, w: 10, r: 40, o: 20 });
  assert.deepEqual(I.advanceCodex(cx, reading(250, 100, 20, 50, 300)), { f: 80, w: 10, r: 60, o: 30 });
  // Lower total: the new reading is the delta.
  assert.deepEqual(I.advanceCodex(cx, reading(30, 10, 0, 5, 35)), { f: 20, w: 0, r: 10, o: 5 });
  assert.deepEqual(I.advanceCodex(cx, reading(60, 20, 0, 15, 75)), { f: 20, w: 0, r: 10, o: 10 });
  assert.equal(cx.resets, 1);
  assert.equal(cx.normT, 375);
  assert.equal(cx.normT, cx.retiredT + cx.last.T);
});

// ---- rolling and calendar weeks ----------------------------------------------

test('rolling chain: a gap of a week starts a new window; an event at the end starts the next one', () => {
  const t0 = Date.UTC(2026, 10, 1, 12);
  const ev = (t, o) => ({ t, f: 0, w: 0, r: 0, o });
  const events = [ev(t0, 10), ev(t0 + 3 * DAY, 20), ev(t0 + 9 * DAY, 30), ev(t0 + 9.5 * DAY, 40)];
  const r1 = I.inferredWeek(events, t0 + 10 * DAY);
  assert.equal(r1.anchorAt, new Date(t0 + 9 * DAY).toISOString());
  assert.equal(r1.resetAt, new Date(t0 + 16 * DAY).toISOString());
  assert.equal(r1.active, true);
  assert.equal(r1.total, 70);
  assert.equal(r1.events, 2);
  // Past the current window's end: inactive, zero tokens; the next usage starts a new window.
  const r2 = I.inferredWeek(events, t0 + 17 * DAY);
  assert.equal(r2.active, false);
  assert.equal(r2.total, 0);
  assert.equal(r2.events, 0);
  // An event exactly one week after the anchor is not in the first window: it anchors the next.
  const r3 = I.inferredWeek([ev(t0, 1), ev(t0 + 7 * DAY, 2)], t0 + 8 * DAY);
  assert.equal(r3.anchorAt, new Date(t0 + 7 * DAY).toISOString());
  assert.equal(r3.total, 2);
});

test('calendar week: starts at local Monday 00:00 (Sunday with weekStart sun)', () => {
  const monday = new Date(2026, 10, 9).getTime();
  const sunday = new Date(2026, 10, 8).getTime();
  assert.equal(I.calendarStart(monday, 'mon'), monday);
  assert.equal(I.calendarStart(monday + 1, 'mon'), monday);
  assert.equal(I.calendarStart(new Date(2026, 10, 15, 23, 59, 59, 999).getTime(), 'mon'), monday);
  assert.equal(I.calendarStart(monday - 1, 'mon'), new Date(2026, 10, 2).getTime());
  assert.equal(I.calendarStart(monday, 'sun'), sunday);
  assert.equal(I.calendarStart(sunday, 'sun'), sunday);
});

test('calendar week: an event at Monday 00:00 is in the week, one millisecond earlier is not', () => {
  const monday = new Date(2026, 10, 9).getTime();
  const now = new Date(2026, 10, 11, 12).getTime();
  const events = [
    { t: monday - 1, f: 1, w: 0, r: 0, o: 0 },
    { t: monday, f: 2, w: 0, r: 0, o: 0 },
  ];
  const c = I.calendarOut(events, now, 'mon');
  assert.equal(c.startAt, new Date(monday).toISOString());
  assert.equal(c.total, 2);
  assert.equal(c.events, 1);
});

test('Codex weekly reset: a reset time that has passed is stale and inactive; no secondary means unknown', () => {
  const resetSec = Math.floor((NOW - 3600000) / 1000);
  const past = { t: NOW - 1000, plan: null, p: null, s: { u: 50, r: resetSec } };
  const r = I.providerWeek([], past, NOW);
  assert.equal(r.stale, true);
  assert.equal(r.active, false);
  assert.equal(r.resetAt, new Date(resetSec * 1000).toISOString());
  assert.equal(I.limitsOut(past, NOW).stale, true);
  const none = I.providerWeek([], null, NOW);
  assert.equal(none.anchorAt, null);
  assert.equal(none.stale, true);
});

// ---- reading files -----------------------------------------------------------

test('JSONL reading: a partial last line waits for its newline; CRLF and blank lines are handled', () => {
  const dir = tempDir('scan');
  try {
    const file = path.join(dir, 'a.jsonl');
    fs.writeFileSync(file, 'one\r\n\n   \ntwo');
    const fd = fs.openSync(file, 'r');
    try {
      const first = [];
      const next = I.scanRange(fd, 0, fs.statSync(file).size, (b) => first.push(b.toString('utf8')));
      assert.deepEqual(first, ['one']);
      assert.equal(next, Buffer.byteLength('one\r\n\n   \n'));
      fs.appendFileSync(file, '\nthree\n');
      const second = [];
      const end = I.scanRange(fd, next, fs.statSync(file).size, (b) => second.push(b.toString('utf8')));
      assert.deepEqual(second, ['two', 'three']);
      assert.equal(end, fs.statSync(file).size);
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Grok: per-turn sums equal the session totals; a turn without endedAt uses updatedAt', () => {
  const sessionA = path.join(FIXTURES, 'grok', 'sessions', 'cwd-one', 'session-a', 'usage.json');
  const unitA = I.readGrokUnit(sessionA, fs.statSync(sessionA), { unreadable: new Map() });
  assert.equal(unitA.checked, 1);
  assert.equal(unitA.chk, 0);
  assert.equal(unitA.approx, 0);
  assert.deepEqual(
    unitA.events.map((e) => e.t),
    [Date.parse('2026-11-11T14:00:00.000Z'), Date.parse('2026-11-11T16:30:00.000Z')]
  );
  assert.equal(unitA.events.reduce((a, e) => a + e.f + e.w + e.r + e.o, 0), 1300);

  const dir = tempDir('grok');
  try {
    const file = path.join(dir, 'usage.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        sessionId: 'synthetic',
        updatedAt: '2026-11-11T16:00:00.000Z',
        session: { inputTokens: 30, outputTokens: 5, cachedReadTokens: 0, cacheCreationTokens: 0 },
        turns: [{ turnNumber: 1, inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cacheCreationTokens: 0 }],
      })
    );
    const unit = I.readGrokUnit(file, fs.statSync(file), { unreadable: new Map() });
    assert.equal(unit.chk, 1); // turn input 10 differs from session input 30
    assert.equal(unit.approx, 2); // the turn has no endedAt; the 20 unexplained input tokens are placed at updatedAt
    const updated = Date.parse('2026-11-11T16:00:00.000Z');
    assert.ok(unit.events.every((e) => e.t === updated));
    assert.equal(unit.events.reduce((a, e) => a + e.f + e.w + e.r + e.o, 0), 35);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- fixtures end to end -----------------------------------------------------

test('Claude fixtures: duplicates counted once across files; malformed, untimed and zero records handled', () => {
  const snap = fixtureRun().snapshot;
  const c = snap.providers.claude;
  assert.equal(c.available, true);
  assert.equal(c.diagnostics.files, 2);
  assert.equal(c.diagnostics.linesRead, 11);
  assert.equal(c.diagnostics.usageRecords, 9);
  assert.equal(c.diagnostics.duplicatesSkipped, 3);
  assert.equal(c.diagnostics.parseErrors, 1);
  assert.equal(c.diagnostics.eventsKept, 4);
  assert.ok(c.diagnostics.notes.some((n) => /without a valid timestamp/.test(n)));
  assert.ok(c.diagnostics.notes.some((n) => /1 message\.id group\(s\) had differing usage/.test(n)));
  assert.equal(windowOf(snap, 'claude', '1w').total, 1239);
  assert.equal(windowOf(snap, 'claude', '1w').excludingCacheReads, 239);
  assert.equal(windowOf(snap, 'claude', '1h').total, 1214);
  assert.equal(windowOf(snap, 'claude', '1h').events, 2);
  assert.equal(c.weekly.rolling.source, 'inferred');
  assert.equal(c.weekly.rolling.anchorAt, '2026-11-08T17:00:00.000Z');
  assert.equal(c.weekly.rolling.total, 1239);
  assert.equal(c.weekly.rolling.active, true);
  assert.ok(fixtureRun().detail.claude.checks.every((k) => k.ok));
});

test('Codex fixtures: deltas across files, a reset, the latest rate limits and the weekly provider reset', () => {
  const run = fixtureRun();
  const x = run.snapshot.providers.codex;
  assert.equal(x.available, true);
  assert.equal(x.diagnostics.files, 2);
  assert.equal(x.diagnostics.linesRead, 9);
  assert.equal(x.diagnostics.usageRecords, 5);
  assert.equal(x.diagnostics.parseErrors, 1);
  assert.equal(x.diagnostics.eventsKept, 5);
  assert.ok(x.diagnostics.notes.some((n) => /1 cumulative decrease/.test(n)));
  assert.equal(windowOf(run.snapshot, 'codex', '1d').total, 1475);
  assert.equal(windowOf(run.snapshot, 'codex', '1d').excludingCacheReads, 1355);
  assert.equal(windowOf(run.snapshot, 'codex', '4h').total, 40); // the 13:00 reset reading is before the 13:15 start
  assert.equal(windowOf(run.snapshot, 'codex', '8h').total, 375);
  const r = x.weekly.rolling;
  assert.equal(r.source, 'provider');
  assert.equal(r.anchorAt, '2026-11-09T17:00:00.000Z');
  assert.equal(r.resetAt, '2026-11-16T17:00:00.000Z');
  assert.equal(r.active, true);
  assert.equal(r.stale, false);
  assert.equal(r.total, 1475);
  assert.equal(x.limits.observedAt, '2026-11-11T16:00:00.000Z');
  assert.equal(x.limits.planType, 'plus');
  assert.equal(x.limits.stale, false);
  assert.equal(x.limits.primary.usedPercent, 12.5);
  assert.equal(x.limits.primary.windowMinutes, 300);
  assert.equal(x.limits.secondary.usedPercent, 40);
  assert.equal(x.limits.secondary.windowMinutes, 10080);
  assert.equal(x.limits.secondary.resetsAt, '2026-11-16T17:00:00.000Z');
  assert.ok(run.detail.codex.checks.every((k) => k.ok));
  assert.match(run.detail.codex.checks[0].text, /2\/2 files/);
});

test('Grok fixtures: turn times and sums; a malformed usage.json; a folder without usage.json is ignored', () => {
  const run = fixtureRun();
  const g = run.snapshot.providers.grok;
  assert.equal(g.available, true);
  assert.equal(g.diagnostics.files, 2);
  assert.equal(g.diagnostics.usageRecords, 2);
  assert.equal(g.diagnostics.parseErrors, 1);
  assert.equal(g.diagnostics.eventsKept, 2);
  assert.equal(g.diagnostics.timeSource, 'exact');
  assert.ok(g.diagnostics.notes.some((n) => /without usage\.json/.test(n)));
  assert.equal(windowOf(run.snapshot, 'grok', '1h').total, 500);
  assert.equal(windowOf(run.snapshot, 'grok', '4h').total, 1300);
  assert.equal(windowOf(run.snapshot, 'grok', '4h').excludingCacheReads, 900);
  assert.equal(g.weekly.rolling.anchorAt, '2026-11-11T14:00:00.000Z');
  assert.equal(g.weekly.rolling.total, 1300);
  assert.deepEqual(run.detail.grok.checks.map((k) => k.ok), [true]);
  assert.match(run.detail.grok.checks[0].text, /1\/1 sessions/);
});

test('unavailable providers: zero windows, a note, and no error entry when the data roots are missing', () => {
  const { snapshot: snap } = engine.run({ now: NOW, cachePath: null, roots: MISSING });
  assert.deepEqual(snap.errors, []);
  for (const id of ['claude', 'codex', 'grok']) {
    const p = snap.providers[id];
    assert.equal(p.available, false);
    assert.equal(p.windows.length, 8);
    assert.ok(p.windows.every((w) => w.total === 0 && w.events === 0));
    assert.equal(p.weekly.rolling.active, false);
    assert.equal(p.weekly.calendar.total, 0);
    assert.equal(p.limits, null);
    assert.ok(p.diagnostics.notes.some((n) => /not found/.test(n)));
  }
});

test('snapshot contract: validateSnapshot passes for fixture runs and for an all-unavailable run', () => {
  validateSnapshot(fixtureRun().snapshot);
  validateSnapshot(fixtureRun({ weekStart: 'sun' }).snapshot);
  validateSnapshot(engine.run({ now: NOW, cachePath: null, roots: MISSING }).snapshot);
});

test('incremental index: appended lines are read, a shrunk file is reparsed, a corrupt index is rebuilt', () => {
  const dir = tempDir('index');
  try {
    const roots = { claude: path.join(dir, 'claude'), codex: path.join(dir, 'codex'), grok: path.join(dir, 'grok') };
    for (const id of ['claude', 'codex', 'grok']) fs.cpSync(ROOTS[id], roots[id], { recursive: true });
    const cachePath = path.join(dir, 'index.json');
    const cold = () => engine.run({ now: NOW, cachePath: null, roots }).snapshot;

    const first = engine.run({ now: NOW, cachePath, roots });
    assert.equal(first.cache.status, 'new');
    assert.equal(fs.existsSync(cachePath), true);

    // Append one record (8 tokens, 16:55 UTC) to a Claude file: only the new bytes are read.
    const claudeFile = path.join(roots.claude, 'projects', 'proj-one', 'session-a.jsonl');
    fs.appendFileSync(
      claudeFile,
      '{"type":"assistant","timestamp":"2026-11-11T16:55:00.000Z","requestId":"req_E","message":{"id":"msg_E","usage":{"input_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":7}}}\n'
    );
    const warm = engine.run({ now: NOW, cachePath, roots });
    assert.equal(warm.cache.status, 'hit');
    assert.deepEqual(warm.snapshot, cold());
    assert.equal(windowOf(warm.snapshot, 'claude', '1w').total, 1247);

    // Shrink the file to its first two lines: it is reparsed from the start.
    const kept = fs.readFileSync(claudeFile, 'utf8').split('\n').slice(0, 2);
    fs.writeFileSync(claudeFile, `${kept.join('\n')}\n`);
    const shrunk = engine.run({ now: NOW, cachePath, roots });
    assert.deepEqual(shrunk.snapshot, cold());
    assert.equal(windowOf(shrunk.snapshot, 'claude', '1w').total, 1180); // msg_A and msg_D remain

    // A corrupt index is rebuilt, with a note.
    fs.writeFileSync(cachePath, '{"version": 2, "providers": ');
    const rebuilt = engine.run({ now: NOW, cachePath, roots });
    assert.equal(rebuilt.cache.status, 'rebuilt');
    assert.ok(rebuilt.snapshot.providers.codex.diagnostics.notes.some((n) => /corrupt/.test(n)));
    const withoutNotes = (s) => ({
      ...s,
      providers: Object.fromEntries(
        Object.entries(s.providers).map(([k, p]) => [k, { ...p, diagnostics: { ...p.diagnostics, notes: [] } }])
      ),
    });
    assert.deepEqual(withoutNotes(rebuilt.snapshot), withoutNotes(cold()));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('command line: bad arguments are rejected; a bad argument exits 2 before any data is read', () => {
  assert.throws(() => engine.parseArgs(['--json', '--week-start', 'tue']), /mon or sun/);
  assert.throws(() => engine.parseArgs(['--json', '--now', 'not-a-date']), /ISO-8601/);
  assert.throws(() => engine.parseArgs(['--now', '2026-11-11T17:00:00Z']), /--json or --diagnostics/);
  const opts = engine.parseArgs(['--diagnostics', '--now', '2026-11-11T17:00:00Z', '--week-start', 'sun']);
  assert.equal(opts.mode, 'diagnostics');
  assert.equal(opts.now, NOW);
  assert.equal(opts.weekStart, 'sun');
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'usage-engine.js'), '--json', '--bogus'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 2);
});
