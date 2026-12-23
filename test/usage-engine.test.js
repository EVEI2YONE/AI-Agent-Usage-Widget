'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const engine = require('../usage-engine.js');
const { parseRateTable } = require('../usage-pricing.js');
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
const MINUTE = 60 * 1000;
const RECENT_MS = 900000;
const WINDOW_IDS = ['5m', '15m', '30m', '1h', '4h', '8h', '1d', '1w'];
const METRIC_KEYS = ['tokens', 'total', 'excludingCacheReads', 'events', 'cost', 'efficiency'];
const COST_KEYS = ['currency', 'fresh', 'cacheWrite', 'cacheRead', 'output', 'total', 'excludingCacheReads', 'coverage'];
const SONNET = 'claude-sonnet-5-5';
const SONNET_DATED = 'claude-sonnet-5-5-20261101';
const HAIKU = 'claude-haiku-5-5';
const ONE_MILLION = 1000000;
// Approved rates (CTX-004), in memory. They are copied from test/pricing.test.js; no test reads pricing.json.
const APPROVED = {
  _comment: 'USD per million tokens. Keys are model-id prefixes (longest match wins).',
  defaultMultipliers: { cache_read: 0.05, cache_write_5m: 1.25, cache_write_1h: 2.0 },
  [SONNET]: {
    input: 2.0,
    output: 10.0,
    status: 'fitted',
    evidence: 'Least squares over 20 session cost-state records; exact to 4 decimals (in 2, out 10, cache read 0.10, 5m write 2.50, 1h write 4.00 USD/M).',
  },
  [HAIKU]: {
    input: 0.1,
    output: 0.5,
    status: 'fitted-partial',
    evidence: 'One cost-state record with input/output tokens only; cache multipliers assumed from defaultMultipliers.',
  },
};
const RATES = parseRateTable(APPROVED).table;
// A rate file that does not exist. The engine must read it as absent and never create it.
const ABSENT_RATES = path.join(FIXTURES, 'no-rates', 'absent-rates.json');

function ratesWithSonnet(input, output) {
  return parseRateTable({
    ...APPROVED,
    [SONNET]: { input, output, status: 'fitted', evidence: 'test rate' },
  }).table;
}

function near(actual, expected) {
  assert.equal(typeof actual, 'number', `expected a number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) < 1e-12, `expected ${expected}, got ${actual}`);
}

function fixtureRun(extra = {}) {
  return engine.run({ now: NOW, cachePath: null, roots: ROOTS, rateTable: RATES, ...extra });
}

function windowOf(snapshot, provider, id) {
  return snapshot.providers[provider].windows.find((w) => w.id === id);
}

// The diagnostics notes that a rebuild adds; everything else must match a cold run.
function stripNotes(s) {
  return {
    ...s,
    providers: Object.fromEntries(
      Object.entries(s.providers).map(([k, p]) => [k, { ...p, diagnostics: { ...p.diagnostics, notes: [] } }])
    ),
  };
}

function sid(provider, raw) {
  return I.sessionKeyOf(provider, raw);
}

function withTemp(name, fn) {
  const dir = path.join(__dirname, `.tmp-${name}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function rootsIn(dir) {
  return { claude: path.join(dir, 'claude'), codex: path.join(dir, 'codex'), grok: path.join(dir, 'grok') };
}

function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
}

function writeJson(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc));
}

// One Claude usage record. tok: f fresh input, w cache write, r cache read, o output.
// extra: model, sessionId (omitted when undefined), cache (the usage.cache_creation object).
function claudeRec(at, id, tok, extra = {}) {
  const usage = {
    input_tokens: tok.f || 0,
    cache_creation_input_tokens: tok.w || 0,
    cache_read_input_tokens: tok.r || 0,
    output_tokens: tok.o || 0,
  };
  if (extra.cache !== undefined) usage.cache_creation = extra.cache;
  const message = { id, usage };
  if (extra.model !== undefined) message.model = extra.model;
  const rec = { type: 'assistant', timestamp: at, requestId: `req_${id}`, message };
  if (extra.sessionId !== undefined) rec.sessionId = extra.sessionId;
  return rec;
}

function codexMeta(at, id) {
  return { timestamp: at, type: 'session_meta', payload: { id } };
}

function codexModel(at, model) {
  return { timestamp: at, type: 'turn_context', payload: { model } };
}

// A cumulative token_count reading: input (including cached), cached input, cache write, output.
function codexCount(at, input, cached, cacheWrite, output) {
  return {
    timestamp: at,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          cache_write_input_tokens: cacheWrite,
          output_tokens: output,
        },
      },
      rate_limits: null,
    },
  };
}

function pickMetric(o) {
  return {
    tokens: o.tokens,
    total: o.total,
    excludingCacheReads: o.excludingCacheReads,
    events: o.events,
    cost: o.cost,
    efficiency: o.efficiency,
  };
}

// ---- snapshot contract -----------------------------------------------------

const BASE_PROVIDER_KEYS = ['id', 'label', 'available', 'newestEventAt', 'windows', 'weekly', 'limits', 'diagnostics'];
const ANALYTICS_KEYS = ['version', 'pricing', 'total', 'recent15m', 'windows', 'weekly', 'models', 'sessions', 'sessionCount', 'coverage'];
const ANALYTICS_COVERAGE_KEYS = [
  'complete',
  'unpricedTokens',
  'assumedCacheWriteTokens',
  'unknownModelTokens',
  'unknownSessionTokens',
  'inconsistentCacheEvents',
  'conflicts',
  'notes',
];
const RATE_STATUSES = ['fitted', 'fitted-partial', 'assumed', 'unpriced'];
const PRICING_STATUSES = ['loaded', 'unavailable', 'not-applicable'];

function keysOf(o, expected, where) {
  assert.deepEqual(Object.keys(o).sort(), [...expected].sort(), `keys of ${where}`);
}

const isInt = (v) => Number.isInteger(v) && v >= 0;
const isIso = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v);
const isShare = (v) => v === null || (typeof v === 'number' && v >= 0 && v <= 1);
const sumBy = (rows, f) => rows.reduce((a, r) => a + f(r), 0);
const isSorted = (xs) => xs.every((x, i) => i === 0 || xs[i - 1] <= x);

// The schema-1 base fields and shapes: exact keys, types and the arithmetic the mod relies on.
function validateBase(s) {
  keysOf(s, ['schema', 'generatedAt', 'weekStart', 'providers', 'errors'], 'snapshot');
  assert.equal(s.schema, 1);
  assert.ok(isIso(s.generatedAt));
  assert.ok(s.weekStart === 'mon' || s.weekStart === 'sun');
  keysOf(s.providers, ['claude', 'codex', 'grok'], 'providers');
  assert.ok(Array.isArray(s.errors));
  for (const e of s.errors) {
    keysOf(e, ['provider', 'message'], 'error');
    assert.equal(typeof e.message, 'string');
  }
  for (const id of ['claude', 'codex', 'grok']) {
    const p = s.providers[id];
    const expected = p.analytics === undefined ? BASE_PROVIDER_KEYS : [...BASE_PROVIDER_KEYS, 'analytics'];
    keysOf(p, expected, id);
    assert.equal(p.id, id);
    assert.equal(typeof p.label, 'string');
    assert.equal(typeof p.available, 'boolean');
    assert.ok(p.newestEventAt === null || isIso(p.newestEventAt));
    assert.deepEqual(p.windows.map((w) => w.id), WINDOW_IDS);
    for (const w of p.windows) {
      keysOf(w, ['id', 'label', 'bucketMs', 'count', 'start', 'end', 'tokens', 'total', 'excludingCacheReads', 'events', 'buckets'], `${id} ${w.id}`);
      keysOf(w.tokens, ['fresh', 'cacheWrite', 'cacheRead', 'output'], `${id} ${w.id} tokens`);
      for (const v of Object.values(w.tokens)) assert.ok(isInt(v));
      assert.ok(isInt(w.total) && isInt(w.excludingCacheReads) && isInt(w.events));
      assert.ok(isIso(w.start) && isIso(w.end));
      assert.equal(w.buckets.length, w.count);
      for (const b of w.buckets) {
        keysOf(b, ['start', 'total', 'excludingCacheReads'], `${id} ${w.id} bucket`);
        assert.ok(isIso(b.start) && isInt(b.total) && isInt(b.excludingCacheReads));
      }
      assert.equal(w.buckets.reduce((a, b) => a + b.total, 0), w.total);
      assert.equal(w.total, Object.values(w.tokens).reduce((a, v) => a + v, 0));
      assert.equal(w.excludingCacheReads, w.total - w.tokens.cacheRead);
    }
    keysOf(p.weekly, ['rolling', 'calendar'], `${id} weekly`);
    const r = p.weekly.rolling;
    keysOf(r, ['source', 'anchorAt', 'resetAt', 'active', 'stale', 'tokens', 'total', 'excludingCacheReads', 'events'], `${id} rolling`);
    assert.ok(r.source === 'provider' || r.source === 'inferred');
    assert.equal(typeof r.active, 'boolean');
    assert.equal(typeof r.stale, 'boolean');
    keysOf(p.weekly.calendar, ['startAt', 'endAt', 'tokens', 'total', 'excludingCacheReads', 'events'], `${id} calendar`);
    if (p.limits !== null) {
      keysOf(p.limits, ['observedAt', 'stale', 'planType', 'primary', 'secondary'], `${id} limits`);
      for (const k of ['primary', 'secondary']) {
        const win = p.limits[k];
        if (win !== null) {
          keysOf(win, ['usedPercent', 'windowMinutes', 'resetsAt'], `${id} limits ${k}`);
          assert.equal(typeof win.usedPercent, 'number');
        }
      }
    }
    keysOf(p.diagnostics, ['files', 'bytes', 'linesRead', 'usageRecords', 'duplicatesSkipped', 'parseErrors', 'eventsKept', 'timeSource', 'notes'], `${id} diagnostics`);
    assert.ok(['exact', 'approx'].includes(p.diagnostics.timeSource));
    assert.ok(p.diagnostics.notes.every((n) => typeof n === 'string'));
  }
}

// The additive analytics block, version 1: every metric shape, and reconciliation with the
// provider's legacy totals and with the sums over its models and sessions.
function validateMetric(m, where) {
  keysOf(m, METRIC_KEYS, where);
  keysOf(m.tokens, ['fresh', 'cacheWrite', 'cacheRead', 'output'], where);
  for (const v of Object.values(m.tokens)) assert.ok(isInt(v), `${where} token`);
  const total = m.tokens.fresh + m.tokens.cacheWrite + m.tokens.cacheRead + m.tokens.output;
  assert.equal(m.total, total, `${where} total`);
  assert.equal(m.excludingCacheReads, total - m.tokens.cacheRead, `${where} excludingCacheReads`);
  assert.ok(isInt(m.events), where);
  keysOf(m.cost, COST_KEYS, `${where} cost`);
  assert.equal(m.cost.currency, 'USD');
  const components = ['fresh', 'cacheWrite', 'cacheRead', 'output'];
  for (const k of [...components, 'total', 'excludingCacheReads']) {
    const v = m.cost[k];
    assert.ok(v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0), `${where} cost.${k}`);
  }
  keysOf(m.cost.coverage, ['complete', 'unpricedTokens', 'assumedCacheWriteTokens'], `${where} coverage`);
  assert.ok(isInt(m.cost.coverage.unpricedTokens) && m.cost.coverage.unpricedTokens <= total, `${where} unpriced`);
  assert.ok(isInt(m.cost.coverage.assumedCacheWriteTokens), where);
  const allPriced = components.every((k) => m.cost[k] !== null);
  assert.equal(m.cost.coverage.complete, allPriced, `${where}: complete means every component is priced`);
  if (allPriced) {
    near(m.cost.total, m.cost.fresh + m.cost.cacheWrite + m.cost.cacheRead + m.cost.output);
  } else {
    assert.equal(m.cost.total, null, `${where}: total is n/a when a component is`);
  }
  keysOf(m.efficiency, ['cacheReadShare', 'outputShare', 'cost'], `${where} efficiency`);
  keysOf(m.efficiency.cost, ['cacheReadShare', 'outputShare'], `${where} cost efficiency`);
  const shares = [m.efficiency.cacheReadShare, m.efficiency.outputShare, m.efficiency.cost.cacheReadShare, m.efficiency.cost.outputShare];
  for (const v of shares) assert.ok(isShare(v), `${where} share ${v}`);
  const inputSide = m.tokens.fresh + m.tokens.cacheWrite + m.tokens.cacheRead;
  assert.equal(m.efficiency.cacheReadShare, inputSide > 0 ? m.tokens.cacheRead / inputSide : null, `${where} cacheReadShare`);
  assert.equal(m.efficiency.outputShare, total > 0 ? m.tokens.output / total : null, `${where} outputShare`);
  if (!allPriced) assert.equal(m.efficiency.cost.outputShare, null, `${where}: cost share n/a without complete cost`);
}

function validateAnalytics(a, p, s, id) {
  const where = `${id} analytics`;
  keysOf(a, ANALYTICS_KEYS, where);
  assert.equal(a.version, 1);
  keysOf(a.pricing, ['status', 'diagnostic'], where);
  assert.ok(PRICING_STATUSES.includes(a.pricing.status));
  if (id === 'claude') assert.notEqual(a.pricing.status, 'not-applicable');
  else assert.equal(a.pricing.status, 'not-applicable');
  if (a.pricing.status === 'unavailable') assert.equal(typeof a.pricing.diagnostic, 'string');
  else assert.equal(a.pricing.diagnostic, null);

  validateMetric(a.total, `${where} total`);
  keysOf(a.recent15m, ['start', 'end', ...METRIC_KEYS], `${where} recent15m`);
  assert.equal(a.recent15m.end, s.generatedAt);
  assert.equal(a.recent15m.start, new Date(Date.parse(s.generatedAt) - RECENT_MS).toISOString());
  validateMetric(pickMetric(a.recent15m), `${where} recent15m`);

  assert.deepEqual(a.windows.map((w) => w.id), WINDOW_IDS);
  a.windows.forEach((w, i) => {
    const legacy = p.windows[i];
    keysOf(w, ['id', 'label', 'start', 'end', ...METRIC_KEYS, 'buckets'], `${where} window ${w.id}`);
    assert.equal(w.start, legacy.start);
    assert.equal(w.end, legacy.end);
    assert.equal(w.total, legacy.total, `${w.id} total matches the legacy window`);
    assert.deepEqual(w.tokens, legacy.tokens);
    assert.equal(w.events, legacy.events);
    assert.equal(w.buckets.length, legacy.count);
    w.buckets.forEach((b, j) => {
      keysOf(b, ['start', 'total', 'excludingCacheReads', 'cost'], `${where} bucket`);
      assert.equal(b.start, legacy.buckets[j].start);
      assert.equal(b.total, legacy.buckets[j].total);
      assert.equal(b.excludingCacheReads, legacy.buckets[j].excludingCacheReads);
      keysOf(b.cost, COST_KEYS, `${where} bucket cost`);
    });
    assert.equal(sumBy(w.buckets, (b) => b.total), w.total, `${w.id} buckets sum to the window`);
    validateMetric(pickMetric(w), `${where} window ${w.id}`);
  });

  keysOf(a.weekly, ['rolling', 'calendar'], `${where} weekly`);
  keysOf(a.weekly.rolling, ['source', 'anchorAt', 'resetAt', 'active', 'stale', ...METRIC_KEYS], `${where} rolling`);
  validateMetric(pickMetric(a.weekly.rolling), `${where} rolling`);
  assert.equal(a.weekly.rolling.total, p.weekly.rolling.total);
  keysOf(a.weekly.calendar, ['startAt', 'endAt', ...METRIC_KEYS], `${where} calendar`);
  validateMetric(pickMetric(a.weekly.calendar), `${where} calendar`);
  assert.equal(a.weekly.calendar.total, p.weekly.calendar.total);

  for (const row of a.models) {
    keysOf(row, ['model', 'pricingStatus', ...METRIC_KEYS], `${where} model row`);
    assert.ok(row.pricingStatus === null || RATE_STATUSES.includes(row.pricingStatus));
    validateMetric(pickMetric(row), `${where} model ${row.model}`);
  }
  assert.ok(isSorted(a.models.map((r) => -r.total)), 'model rows sorted by total, largest first');
  assert.equal(sumBy(a.models, (r) => r.total), a.total.total, 'model rows reconcile with the provider total');
  assert.equal(sumBy(a.models, (r) => r.events), a.total.events);

  for (const row of a.sessions) {
    keysOf(row, ['sessionKey', 'firstAt', 'lastAt', 'models', ...METRIC_KEYS], `${where} session row`);
    assert.ok(row.sessionKey === null || /^[0-9a-f]{16}$/.test(row.sessionKey));
    assert.ok(isIso(row.firstAt) && isIso(row.lastAt) && row.firstAt <= row.lastAt);
    assert.ok(row.models.length > 0 && JSON.stringify(row.models) === JSON.stringify([...row.models].sort()));
    validateMetric(pickMetric(row), `${where} session row`);
  }
  assert.equal(a.sessionCount, a.sessions.filter((r) => r.sessionKey !== null).length);
  assert.equal(sumBy(a.sessions, (r) => r.total), a.total.total, 'session rows reconcile with the provider total');
  assert.equal(sumBy(a.sessions, (r) => r.events), a.total.events);

  keysOf(a.coverage, ANALYTICS_COVERAGE_KEYS, `${where} coverage`);
  assert.equal(a.coverage.complete, a.total.cost.coverage.complete);
  assert.equal(a.coverage.unpricedTokens, a.total.cost.coverage.unpricedTokens);
  assert.ok(a.coverage.notes.every((n) => typeof n === 'string'));
}

function validateSnapshot(s) {
  validateBase(s);
  for (const id of ['claude', 'codex', 'grok']) {
    const p = s.providers[id];
    if (p.analytics !== undefined) validateAnalytics(p.analytics, p, s, id);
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

// ---- dedupe, Codex deltas and Grok -----------------------------------------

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

test('dedupe keeps one known model and session, marks conflicting known values unknown, and counts them', () => {
  const base = { t: 1000, f: 1, w: 0, r: 0, o: 0 };
  const sameModel = I.dedupeClaude([
    { ...base, k: 'z', m: engine.UNKNOWN_MODEL, s: null },
    { ...base, k: 'z', m: SONNET, s: sid('claude', 'one') },
  ]);
  assert.equal(sameModel.events[0].m, SONNET);
  assert.equal(sameModel.events[0].s, sid('claude', 'one'));
  assert.deepEqual(sameModel.conflicts, { models: 0, sessions: 0, cacheDurations: 0 });

  const models = I.dedupeClaude([
    { ...base, k: 'z', m: SONNET },
    { ...base, k: 'z', m: HAIKU },
  ]);
  assert.equal(models.events[0].m, engine.UNKNOWN_MODEL);
  assert.equal(models.conflicts.models, 1);
  assert.equal(models.duplicates, 1);

  const sessions = I.dedupeClaude([
    { ...base, k: 'y', s: sid('claude', 'one') },
    { ...base, k: 'y', s: sid('claude', 'two') },
  ]);
  assert.equal(sessions.events[0].s, null);
  assert.equal(sessions.conflicts.sessions, 1);
});

test('dedupe takes the cache-write split from the copies at the merged total, and flags conflicts', () => {
  const base = { t: 1000, f: 0, r: 0, o: 0, m: SONNET, s: null };
  const explicitWins = I.dedupeClaude([
    { ...base, k: 'c', w: 100, al: 100 },
    { ...base, k: 'c', w: 100, a5: 100 },
  ]);
  assert.equal(explicitWins.events[0].w, 100);
  assert.equal(explicitWins.events[0].a5, 100);
  assert.equal(explicitWins.events[0].al, undefined);
  assert.equal(explicitWins.events[0].bx, undefined);
  assert.equal(explicitWins.conflicts.cacheDurations, 0);

  const conflict = I.dedupeClaude([
    { ...base, k: 'd', w: 100, a5: 100 },
    { ...base, k: 'd', w: 100, a1: 100 },
  ]);
  assert.equal(conflict.events[0].bx, 1);
  assert.equal(conflict.conflicts.cacheDurations, 1);

  // A streamed partial copy with a smaller total does not speak for the split.
  const partial = I.dedupeClaude([
    { ...base, k: 'p', w: 100, a5: 100 },
    { ...base, k: 'p', w: 60, a1: 60 },
  ]);
  assert.equal(partial.events[0].w, 100);
  assert.equal(partial.events[0].a5, 100);
  assert.equal(partial.events[0].a1, undefined);
  assert.equal(partial.conflicts.cacheDurations, 0);
});

test('cache-write split: explicit 1h is kept, explicit 5m wins, a remainder with no duration is assumed 5m', () => {
  const split = I.splitCacheWrite;
  assert.deepEqual(split(100, {}), { a5: 0, a1: 0, al: 100, bx: 0 });
  assert.deepEqual(split(100, { ephemeral_1h_input_tokens: 40 }), { a5: 60, a1: 40, al: 0, bx: 0 });
  assert.deepEqual(split(100, { ephemeral_5m_input_tokens: 30 }), { a5: 30, a1: 0, al: 70, bx: 0 });
  assert.deepEqual(split(100, { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 40 }), { a5: 60, a1: 40, al: 0, bx: 0 });
  assert.deepEqual(split(0, { ephemeral_5m_input_tokens: 5 }), { a5: 0, a1: 0, al: 0, bx: 0 });
});

test('cache-write split: breakdowns that contradict the canonical total are flagged and cannot raise it', () => {
  const split = I.splitCacheWrite;
  assert.deepEqual(split(100, { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 30 }), { a5: 0, a1: 0, al: 0, bx: 1 });
  assert.deepEqual(split(100, { ephemeral_1h_input_tokens: 150 }), { a5: 0, a1: 0, al: 0, bx: 1 });
  assert.deepEqual(split(100, { ephemeral_5m_input_tokens: 150 }), { a5: 0, a1: 0, al: 0, bx: 1 });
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

test('Codex model change: each delta keeps the model in force, and the token baseline stays continuous', () => {
  withTemp('codex-model', (dir) => {
    const roots = rootsIn(dir);
    writeJsonl(path.join(roots.codex, 'sessions', '2026', '11', '10', 'rollout-m.jsonl'), [
      codexMeta('2026-11-10T10:00:00.000Z', 'S1'),
      codexModel('2026-11-10T10:00:01.000Z', 'gpt-a'),
      codexCount('2026-11-10T10:00:02.000Z', 100, 0, 0, 10),
      codexModel('2026-11-10T10:00:03.000Z', 'gpt-b'),
      codexCount('2026-11-10T10:00:04.000Z', 150, 20, 0, 30),
    ]);
    const now = Date.parse('2026-11-10T12:00:00.000Z');
    const run = engine.run({ now, cachePath: null, roots, rateTable: RATES });
    const x = run.snapshot.providers.codex;
    assert.equal(x.diagnostics.eventsKept, 2);
    assert.ok(!x.diagnostics.notes.some((n) => /cumulative decrease/.test(n)), 'no reset: the baseline is continuous');
    assert.ok(run.detail.codex.checks.every((k) => k.ok));
    const a = x.analytics;
    assert.deepEqual(a.models.map((r) => [r.model, r.total]), [['gpt-a', 110], ['gpt-b', 70]]);
    assert.equal(a.total.total, 180);
    assert.equal(a.sessionCount, 1);
    assert.equal(a.sessions[0].sessionKey, sid('codex', 'S1'));
    assert.deepEqual(a.sessions[0].models, ['gpt-a', 'gpt-b']);
    assert.equal(a.sessions[0].total, 180);
    assert.equal(a.total.cost.total, null, 'Codex dollar values are always n/a');
    assert.equal(a.coverage.unknownModelTokens, 0);
  });
});

test('Codex without session_meta or turn_context: unknown model and unknown session, tokens kept', () => {
  withTemp('codex-unknown', (dir) => {
    const roots = rootsIn(dir);
    writeJsonl(path.join(roots.codex, 'archived_sessions', 'rollout-u.jsonl'), [codexCount('2026-11-10T10:00:02.000Z', 10, 0, 0, 5)]);
    const now = Date.parse('2026-11-10T12:00:00.000Z');
    const a = engine.run({ now, cachePath: null, roots, rateTable: RATES }).snapshot.providers.codex.analytics;
    assert.deepEqual(a.models.map((r) => [r.model, r.total]), [[engine.UNKNOWN_MODEL, 15]]);
    assert.deepEqual(a.sessions.map((r) => [r.sessionKey, r.total]), [[null, 15]]);
    assert.equal(a.sessionCount, 0);
    assert.equal(a.coverage.unknownSessionTokens, 15);
  });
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

  withTemp('grok-unit', (dir) => {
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
  });
});

test('Grok: a remainder with no reliable model is unknown; a session model fills turns and remainder only without conflict', () => {
  const doc = (session, turns) => ({
    sessionId: 'G1',
    updatedAt: '2026-11-11T16:30:00.000Z',
    session: { inputTokens: 100, outputTokens: 0, cachedReadTokens: 0, cacheCreationTokens: 0, ...session },
    turns: turns.map((t) => ({
      endedAt: '2026-11-11T16:00:00.000Z',
      inputTokens: 40,
      outputTokens: 0,
      cachedReadTokens: 0,
      cacheCreationTokens: 0,
      ...t,
    })),
  });
  const cases = [
    { label: 'turn model only: remainder unknown', doc: doc({}, [{ model: 'grok-x' }]), models: [['unknown', 60], ['grok-x', 40]] },
    { label: 'session model, turn without model: all grok-x', doc: doc({ model: 'grok-x' }, [{}]), models: [['grok-x', 100]] },
    { label: 'session model conflicts with a turn: remainder unknown', doc: doc({ model: 'grok-x' }, [{ model: 'grok-y' }]), models: [['unknown', 60], ['grok-y', 40]] },
    { label: 'no model anywhere: one unknown row', doc: doc({}, [{}]), models: [['unknown', 100]] },
  ];
  for (const c of cases) {
    withTemp('grok-models', (dir) => {
      const roots = rootsIn(dir);
      writeJson(path.join(roots.grok, 'sessions', 'cwd', 'G1', 'usage.json'), c.doc);
      const now = Date.parse('2026-11-11T17:00:00.000Z');
      const a = engine.run({ now, cachePath: null, roots, rateTable: RATES }).snapshot.providers.grok.analytics;
      assert.deepEqual(a.models.map((r) => [r.model, r.total]), c.models, c.label);
      assert.deepEqual(a.sessions.map((r) => r.sessionKey), [sid('grok', 'G1')], c.label);
      assert.equal(a.total.cost.total, null, `${c.label}: Grok cost is n/a`);
    });
  }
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
  withTemp('scan', (dir) => {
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
  });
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
  // The subagent file joins the parent session: one session holds every event.
  const a = c.analytics;
  assert.equal(a.sessionCount, 1);
  assert.equal(a.sessions[0].sessionKey, sid('claude', 'session-a'));
  assert.equal(a.sessions[0].total, 1239);
  // fixture-model is not a Claude id, so it has no rate: its tokens are unpriced, not zero.
  assert.deepEqual(a.models.map((r) => [r.model, r.pricingStatus]), [['fixture-model', null], [engine.UNKNOWN_MODEL, null]]);
  assert.equal(a.models[0].cost.total, null);
  assert.equal(a.total.cost.total, null);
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

test('unavailable providers: zero windows, a note, no error entry, and every cost n/a', () => {
  const { snapshot: snap } = engine.run({ now: NOW, cachePath: null, roots: MISSING, rateTable: RATES });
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
    assert.equal(p.analytics.total.total, 0);
    assert.equal(p.analytics.total.cost.total, null, `${id}: unavailable cost is n/a`);
    assert.equal(p.analytics.total.cost.coverage.complete, false);
    assert.equal(p.analytics.recent15m.cost.total, null);
  }
});

test('contract: schema 1 base fields are exact; analytics version 1 is additive and validated', () => {
  const s = fixtureRun().snapshot;
  validateSnapshot(s);
  validateSnapshot(fixtureRun({ weekStart: 'sun' }).snapshot);
  validateSnapshot(engine.run({ now: NOW, cachePath: null, roots: MISSING, rateTable: RATES }).snapshot);
  // A schema-1 snapshot without analytics is still a valid schema-1 snapshot.
  const legacy = structuredClone(s);
  for (const id of ['claude', 'codex', 'grok']) delete legacy.providers[id].analytics;
  validateBase(legacy);
  // An extra base key is not allowed.
  const extra = structuredClone(s);
  extra.providers.claude.extra = 1;
  assert.throws(() => validateBase(extra));
  // Constants the contract names.
  assert.equal(engine.SCHEMA, 1);
  assert.equal(engine.ANALYTICS_VERSION, 1);
  assert.equal(engine.INDEX_VERSION, 3);
  assert.equal(engine.RECENT_INTERVAL_MS, RECENT_MS);
  assert.equal(engine.UNKNOWN_MODEL, 'unknown');
});

test('incremental index: appended lines are read, a shrunk file is reparsed, a corrupt index is rebuilt', () => {
  withTemp('index', (dir) => {
    const roots = rootsIn(dir);
    for (const id of ['claude', 'codex', 'grok']) fs.cpSync(ROOTS[id], roots[id], { recursive: true });
    const cachePath = path.join(dir, 'index.json');
    const cold = () => engine.run({ now: NOW, cachePath: null, roots, rateTable: RATES }).snapshot;

    const first = engine.run({ now: NOW, cachePath, roots, rateTable: RATES });
    assert.equal(first.cache.status, 'new');
    assert.equal(fs.existsSync(cachePath), true);

    // Append one record (8 tokens, 16:55 UTC) to a Claude file: only the new bytes are read.
    const claudeFile = path.join(roots.claude, 'projects', 'proj-one', 'session-a.jsonl');
    fs.appendFileSync(
      claudeFile,
      '{"type":"assistant","timestamp":"2026-11-11T16:55:00.000Z","requestId":"req_E","message":{"id":"msg_E","usage":{"input_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":7}}}\n'
    );
    const warm = engine.run({ now: NOW, cachePath, roots, rateTable: RATES });
    assert.equal(warm.cache.status, 'hit');
    assert.deepEqual(warm.snapshot, cold());
    assert.equal(windowOf(warm.snapshot, 'claude', '1w').total, 1247);

    // Shrink the file to its first two lines: it is reparsed from the start.
    const kept = fs.readFileSync(claudeFile, 'utf8').split('\n').slice(0, 2);
    fs.writeFileSync(claudeFile, `${kept.join('\n')}\n`);
    const shrunk = engine.run({ now: NOW, cachePath, roots, rateTable: RATES });
    assert.deepEqual(shrunk.snapshot, cold());
    assert.equal(windowOf(shrunk.snapshot, 'claude', '1w').total, 1180); // msg_A and msg_D remain

    // A corrupt index is rebuilt, with a note.
    fs.writeFileSync(cachePath, '{"version": 3, "providers": ');
    const rebuilt = engine.run({ now: NOW, cachePath, roots, rateTable: RATES });
    assert.equal(rebuilt.cache.status, 'rebuilt');
    assert.ok(rebuilt.snapshot.providers.codex.diagnostics.notes.some((n) => /corrupt/.test(n)));
    const withoutNotes = (s) => ({
      ...s,
      providers: Object.fromEntries(
        Object.entries(s.providers).map(([k, p]) => [k, { ...p, diagnostics: { ...p.diagnostics, notes: [] } }])
      ),
    });
    assert.deepEqual(withoutNotes(rebuilt.snapshot), withoutNotes(cold()));
  });
});

test('a version 2 index is rebuilt on the first run, not failed; the result equals a cold run', () => {
  withTemp('index-v2', (dir) => {
    const roots = rootsIn(dir);
    for (const id of ['claude', 'codex', 'grok']) fs.cpSync(ROOTS[id], roots[id], { recursive: true });
    const cachePath = path.join(dir, 'index.json');
    engine.run({ now: NOW, cachePath, roots, rateTable: RATES });
    const doc = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.equal(doc.version, 3);
    doc.version = 2;
    fs.writeFileSync(cachePath, JSON.stringify(doc));
    const rebuilt = engine.run({ now: NOW, cachePath, roots, rateTable: RATES });
    assert.equal(rebuilt.cache.status, 'rebuilt');
    // The rebuild adds one diagnostic note; the data must equal a cold run.
    const cold = engine.run({ now: NOW, cachePath: null, roots, rateTable: RATES }).snapshot;
    assert.deepEqual(stripNotes(rebuilt.snapshot), stripNotes(cold));
    assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).version, 3);
    assert.equal(engine.run({ now: NOW, cachePath, roots, rateTable: RATES }).cache.status, 'hit');
  });
});

test('warm append equals a cold rebuild with attribution: Claude appends and a Codex model change', () => {
  withTemp('warm-attribution', (dir) => {
    const roots = rootsIn(dir);
    for (const id of ['claude', 'codex', 'grok']) fs.cpSync(ROOTS[id], roots[id], { recursive: true });
    const cachePath = path.join(dir, 'index.json');
    engine.run({ now: NOW, cachePath, roots, rateTable: RATES });
    fs.appendFileSync(
      path.join(roots.claude, 'projects', 'proj-one', 'session-a.jsonl'),
      `${JSON.stringify(claudeRec('2026-11-11T16:55:00.000Z', 'msg_E', { f: 1, o: 7 }, { model: HAIKU, sessionId: 'session-a' }))}\n`
    );
    fs.appendFileSync(
      path.join(roots.codex, 'sessions', '2026', '11', '09', 'rollout-a.jsonl'),
      `${JSON.stringify(codexModel('2026-11-11T16:45:00.000Z', 'gpt-b'))}\n${JSON.stringify(codexCount('2026-11-11T16:46:00.000Z', 90, 30, 0, 20))}\n`
    );
    const warm = engine.run({ now: NOW, cachePath, roots, rateTable: RATES });
    assert.equal(warm.cache.status, 'hit');
    const cold = engine.run({ now: NOW, cachePath: null, roots, rateTable: RATES });
    assert.deepEqual(warm.snapshot, cold.snapshot);
    const models = cold.snapshot.providers.codex.analytics.models.map((r) => r.model).sort();
    assert.deepEqual(models, ['gpt-b', engine.UNKNOWN_MODEL]);
  });
});

test('rate-table changes without an index rebuild give the same result as a cold run', () => {
  withTemp('rates-warm', (dir) => {
    const roots = rootsIn(dir);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'sess-s.jsonl'), [
      claudeRec('2026-11-11T16:00:00.000Z', 'a', { f: ONE_MILLION, o: 100000 }, { model: SONNET, sessionId: 'sess-s' }),
    ]);
    const cachePath = path.join(dir, 'index.json');
    const rateA = ratesWithSonnet(2, 10);
    const rateB = ratesWithSonnet(4, 20);
    const a = engine.run({ now: NOW, cachePath, roots, rateTable: rateA });
    const warmB = engine.run({ now: NOW, cachePath, roots, rateTable: rateB });
    const coldB = engine.run({ now: NOW, cachePath: null, roots, rateTable: rateB });
    assert.equal(warmB.cache.status, 'hit');
    assert.deepEqual(warmB.snapshot, coldB.snapshot);
    near(a.snapshot.providers.claude.analytics.total.cost.total, 2 + 1);
    near(warmB.snapshot.providers.claude.analytics.total.cost.total, 4 + 2);
    assert.equal(warmB.snapshot.providers.claude.analytics.total.total, ONE_MILLION + 100000);
  });
});

test('a missing pricing file gives n/a Claude costs and a diagnostic, without throwing; tokens are unchanged', () => {
  const withRates = fixtureRun().snapshot;
  const absent = engine.run({ now: NOW, cachePath: null, roots: ROOTS, ratesPath: ABSENT_RATES }).snapshot;
  validateSnapshot(absent);
  const c = absent.providers.claude.analytics;
  assert.equal(c.pricing.status, 'unavailable');
  assert.match(c.pricing.diagnostic, /rate table not found: absent-rates\.json/);
  assert.equal(c.total.cost.total, null);
  assert.equal(c.total.cost.coverage.complete, false);
  assert.equal(c.coverage.complete, false);
  assert.ok(c.coverage.notes.some((n) => /rate table not found/.test(n)));
  assert.ok(c.windows.every((w) => w.cost.total === null));
  for (const id of ['claude', 'codex', 'grok']) {
    assert.deepEqual(absent.providers[id].windows, withRates.providers[id].windows, `${id} legacy windows unchanged`);
    assert.deepEqual(absent.providers[id].weekly, withRates.providers[id].weekly, `${id} weekly unchanged`);
    assert.deepEqual(absent.providers[id].analytics.total.tokens, withRates.providers[id].analytics.total.tokens);
  }
});

test('reconciliation: models, sessions, buckets and weekly metrics match the provider totals on the fixtures', () => {
  const snap = fixtureRun().snapshot;
  for (const id of ['claude', 'codex', 'grok']) {
    const p = snap.providers[id];
    const a = p.analytics;
    assert.equal(sumBy(a.models, (r) => r.total), a.total.total, `${id} models`);
    assert.equal(sumBy(a.sessions, (r) => r.total), a.total.total, `${id} sessions`);
    assert.equal(a.total.total, p.windows[7].total, `${id} total is the week window`);
    for (let i = 0; i < 8; i++) {
      assert.equal(a.windows[i].total, p.windows[i].total, `${id} ${WINDOW_IDS[i]}`);
      assert.equal(sumBy(a.windows[i].buckets, (b) => b.total), a.windows[i].total, `${id} ${WINDOW_IDS[i]} buckets`);
    }
    assert.equal(a.weekly.rolling.total, p.weekly.rolling.total, `${id} rolling`);
    assert.equal(a.weekly.calendar.total, p.weekly.calendar.total, `${id} calendar`);
  }
});

test('Codex and Grok costs stay n/a, even for empty intervals; an available Claude empty sum is zero', () => {
  const later = Date.parse('2027-01-01T00:00:00.000Z');
  const snap = engine.run({ now: later, cachePath: null, roots: ROOTS, rateTable: RATES }).snapshot;
  for (const id of ['codex', 'grok']) {
    const a = snap.providers[id].analytics;
    assert.equal(a.recent15m.events, 0);
    assert.equal(a.recent15m.cost.total, null, `${id} empty interval is n/a`);
    assert.equal(a.recent15m.cost.coverage.complete, false);
    assert.equal(a.weekly.rolling.cost.total, null);
  }
  const c = snap.providers.claude.analytics;
  assert.equal(c.recent15m.events, 0);
  assert.equal(c.recent15m.cost.total, 0, 'available Claude, no events: the empty sum is zero');
  assert.equal(c.recent15m.cost.coverage.complete, true);
  // Inactive weekly metrics have no denominator, so the shares are null.
  assert.equal(c.weekly.rolling.active, false);
  assert.equal(c.weekly.rolling.efficiency.cacheReadShare, null);
  assert.equal(c.weekly.rolling.efficiency.outputShare, null);
});

test('recent interval: exact cutoff at -1 ms, at, +1 ms; future events excluded; the aligned 15m window is unchanged', () => {
  withTemp('recent', (dir) => {
    const roots = rootsIn(dir);
    const now = Date.parse('2026-11-11T17:00:30.250Z');
    const at = (ms) => new Date(now + ms).toISOString();
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'sess-r.jsonl'), [
      claudeRec(at(-RECENT_MS - 1), 'a', { f: 1 }, { model: HAIKU }), // one ms before the cutoff
      claudeRec(at(-RECENT_MS), 'b', { f: 2 }, { model: HAIKU }), // exactly at the cutoff
      claudeRec(at(-RECENT_MS + 1), 'c', { f: 4 }, { model: HAIKU }), // one ms inside
      claudeRec(at(0), 'd', { f: 8 }, { model: HAIKU }), // exactly now
      claudeRec(at(1), 'f', { f: 16 }, { model: HAIKU }), // one ms in the future
    ]);
    const run = engine.run({ now, cachePath: null, roots, rateTable: RATES });
    const a = run.snapshot.providers.claude.analytics;
    assert.equal(a.recent15m.start, new Date(now - RECENT_MS).toISOString());
    assert.equal(a.recent15m.end, new Date(now).toISOString());
    assert.equal(a.recent15m.events, 3);
    assert.equal(a.recent15m.total, 14);
    assert.equal(a.total.events, 4, 'every visible event counts toward the total, the future one does not');
    assert.equal(a.total.total, 15);
    assert.ok(run.snapshot.providers.claude.diagnostics.notes.some((n) => /1 event\(s\) after --now ignored/.test(n)));
    // The aligned 15m window keeps its epoch minute buckets: at 17:00:30.250 it starts at 16:46:00.
    const aligned = run.snapshot.providers.claude.windows.find((w) => w.id === '15m');
    assert.equal(aligned.start, '2026-11-11T16:46:00.000Z');
    assert.equal(aligned.events, 1);
    assert.equal(aligned.total, 8);
    assert.equal(a.windows[1].total, 8);
    assert.equal(a.windows[1].events, 1);
  });
});

test('mixed known and unknown models: per-model rows priced, the provider sum n/a, per-event pricing', () => {
  withTemp('mixed', (dir) => {
    const roots = rootsIn(dir);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'sess-1.jsonl'), [
      claudeRec('2026-11-11T16:00:00.000Z', 'a', { f: 1000, w: 300, r: 2000, o: 500 }, {
        model: SONNET_DATED,
        sessionId: 'sess-1',
        cache: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 },
      }),
    ]);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'sess-2.jsonl'), [
      claudeRec('2026-11-11T16:10:00.000Z', 'b', { f: ONE_MILLION }, { model: HAIKU }),
      claudeRec('2026-11-11T16:20:00.000Z', 'c', { f: 500 }),
    ]);
    const a = engine.run({ now: NOW, cachePath: null, roots, rateTable: RATES }).snapshot.providers.claude.analytics;
    assert.deepEqual(a.models.map((r) => [r.model, r.total]), [[HAIKU, ONE_MILLION], [SONNET_DATED, 3800], [engine.UNKNOWN_MODEL, 500]]);
    assert.deepEqual(a.models.map((r) => r.pricingStatus), ['fitted-partial', 'fitted', null]);
    near(a.models[0].cost.total, 0.1);
    near(a.models[1].cost.total, 0.0081);
    assert.equal(a.models[2].cost.total, null, 'unknown model is never priced');
    assert.equal(a.models[2].cost.coverage.unpricedTokens, 500);
    // Known rows keep their dollars; the provider sum is n/a because of the unknown tokens.
    assert.equal(a.total.cost.fresh, null);
    assert.equal(a.total.cost.total, null);
    assert.equal(a.total.cost.coverage.complete, false);
    assert.equal(a.total.cost.coverage.unpricedTokens, 500);
    near(a.total.cost.cacheWrite, 0.0009);
    near(a.total.cost.cacheRead, 0.0002);
    near(a.total.cost.output, 0.005);
    assert.equal(a.total.cost.coverage.assumedCacheWriteTokens, 0);
    assert.equal(a.coverage.unknownModelTokens, 500);
    assert.ok(a.coverage.notes.some((n) => /500 token\(s\) on unknown models are unpriced/.test(n)));
    assert.deepEqual(a.sessions.map((r) => [r.sessionKey, r.total]), [[sid('claude', 'sess-2'), 1000500], [sid('claude', 'sess-1'), 3800]]);
    assert.deepEqual(a.sessions[0].models, [HAIKU, engine.UNKNOWN_MODEL]);
    assert.equal(a.sessionCount, 2);
    // The recent interval holds none of these events: an available Claude empty sum is zero.
    assert.equal(a.recent15m.cost.total, 0);
  });
});

test('per-event pricing: a five-component event prices each component at its ledger rate', () => {
  const ev = { t: NOW, f: 1000, w: 400, r: 2000, o: 500, m: SONNET, s: sid('claude', 'x'), a5: 300, a1: 100 };
  const m = I.metricOut(I.aggregate([ev], I.createPricer(RATES)));
  near(m.cost.fresh, 0.002);
  near(m.cost.cacheWrite, 0.00115); // 300 at 2.50 + 100 at 4.00 per million
  near(m.cost.cacheRead, 0.0002);
  near(m.cost.output, 0.005);
  near(m.cost.total, 0.00835);
  assert.equal(m.cost.coverage.complete, true);
  assert.equal(m.cost.coverage.unpricedTokens, 0);
  // The same event without a rate table is n/a, and its tokens are unchanged.
  const none = I.metricOut(I.aggregate([ev], null));
  assert.equal(none.cost.total, null);
  assert.equal(none.total, m.total);
});

test('window and bucket costs reconcile with the per-event sums when every event is priced', () => {
  withTemp('priced', (dir) => {
    const roots = rootsIn(dir);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'sess-1.jsonl'), [
      claudeRec('2026-11-11T16:00:00.000Z', 'a', { f: 1000, w: 300, r: 2000, o: 500 }, {
        model: SONNET,
        sessionId: 'sess-1',
        cache: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 },
      }),
      claudeRec('2026-11-11T16:50:00.000Z', 'b', { f: 1000000 }, { model: HAIKU, sessionId: 'sess-1' }),
    ]);
    const a = engine.run({ now: NOW, cachePath: null, roots, rateTable: RATES }).snapshot.providers.claude.analytics;
    assert.equal(a.total.cost.coverage.complete, true);
    near(a.total.cost.total, 0.0081 + 0.1);
    for (const w of a.windows) {
      assert.equal(w.cost.coverage.complete, true, w.id);
      const bucketSum = w.buckets.reduce((sum, b) => sum + b.cost.total, 0);
      near(bucketSum, w.cost.total);
    }
    const oneWeek = a.windows.find((w) => w.id === '1w');
    near(oneWeek.cost.total, 0.1081);
    const rolling = a.weekly.rolling;
    near(rolling.cost.total, 0.1081);
  });
});

test('Claude parent and subagent files: one session, duplicates counted once, subagent joins its parent', () => {
  withTemp('subagent', (dir) => {
    const roots = rootsIn(dir);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'sess-P.jsonl'), [
      claudeRec('2026-11-11T16:00:00.000Z', 'x', { f: 100 }, { model: SONNET_DATED }),
    ]);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'sess-P', 'subagents', 'agent-a.jsonl'), [
      claudeRec('2026-11-11T16:01:00.000Z', 'x', { f: 100 }, { sessionId: 'agent-zzz' }), // same message, no model; its own id does not split the session
      claudeRec('2026-11-11T16:02:00.000Z', 'y', { f: 7, o: 3 }, { model: HAIKU }), // no sessionId: the folder names it
    ]);
    const run = engine.run({ now: NOW, cachePath: null, roots, rateTable: RATES });
    const c = run.snapshot.providers.claude;
    assert.equal(c.diagnostics.duplicatesSkipped, 1);
    const a = c.analytics;
    assert.equal(a.total.total, 110);
    assert.equal(a.total.events, 2);
    assert.equal(a.sessionCount, 1);
    assert.deepEqual(a.sessions.map((r) => [r.sessionKey, r.total, r.events]), [[sid('claude', 'sess-P'), 110, 2]]);
    assert.deepEqual(a.sessions[0].models, [HAIKU, SONNET_DATED]);
    assert.deepEqual(a.models.map((r) => [r.model, r.total]), [[SONNET_DATED, 100], [HAIKU, 10]]);
    assert.equal(a.models[0].pricingStatus, 'fitted');
    near(a.models[0].cost.total, 0.0002);
    near(a.models[1].cost.total, 0.0000022);
    near(a.total.cost.total, 0.0002022);
    assert.equal(a.total.cost.coverage.complete, true);
  });
});

test('a record sessionId names its session; a record without one joins its file session', () => {
  withTemp('session-id', (dir) => {
    const roots = rootsIn(dir);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'sess-file.jsonl'), [
      claudeRec('2026-11-11T16:00:00.000Z', 'a', { f: 5 }, { model: HAIKU, sessionId: 'sess-rec' }),
      claudeRec('2026-11-11T16:01:00.000Z', 'b', { f: 6 }, { model: HAIKU }),
    ]);
    const a = engine.run({ now: NOW, cachePath: null, roots, rateTable: RATES }).snapshot.providers.claude.analytics;
    assert.deepEqual(a.sessions.map((r) => [r.sessionKey, r.total]), [[sid('claude', 'sess-file'), 6], [sid('claude', 'sess-rec'), 5]]);
    assert.equal(a.sessionCount, 2);
  });
});

test('Claude cache durations: explicit, legacy, inconsistent and conflicting copies are priced or flagged', () => {
  withTemp('cache-durations', (dir) => {
    const roots = rootsIn(dir);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'c1.jsonl'), [
      claudeRec('2026-11-11T16:00:00.000Z', 'k1', { w: 100 }, { model: SONNET, sessionId: 's', cache: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 0 } }),
      claudeRec('2026-11-11T16:01:00.000Z', 'k2', { w: 40 }, { model: SONNET, sessionId: 's' }),
      claudeRec('2026-11-11T16:02:00.000Z', 'k3', { w: 50 }, { model: SONNET, sessionId: 's', cache: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 20 } }),
      claudeRec('2026-11-11T16:03:00.000Z', 'k4', { w: 60 }, { model: SONNET, sessionId: 's' }),
    ]);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'c2.jsonl'), [
      claudeRec('2026-11-11T16:00:30.000Z', 'k1', { w: 100 }, { model: SONNET, sessionId: 's', cache: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 100 } }),
      claudeRec('2026-11-11T16:01:30.000Z', 'k2', { w: 40 }, { model: SONNET, sessionId: 's', cache: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 0 } }),
    ]);
    const a = engine.run({ now: NOW, cachePath: null, roots, rateTable: RATES }).snapshot.providers.claude.analytics;
    assert.equal(a.total.tokens.cacheWrite, 250, 'canonical cache-write tokens are kept');
    assert.equal(a.total.cost.cacheWrite, null, 'a conflicting or inconsistent breakdown leaves the cache-write cost n/a');
    assert.equal(a.total.cost.coverage.unpricedTokens, 150, 'the conflicting 100 and the inconsistent 50');
    assert.equal(a.total.cost.coverage.assumedCacheWriteTokens, 60, 'only k4 has no breakdown');
    assert.equal(a.coverage.inconsistentCacheEvents, 2);
    assert.equal(a.coverage.conflicts.cacheDurations, 1);
    assert.ok(a.coverage.notes.some((n) => /conflicting cache-duration/.test(n)));
    assert.ok(a.coverage.notes.some((n) => /inconsistent cache-write/.test(n)));
    assert.ok(a.coverage.notes.some((n) => /assumed/.test(n)));
    assert.equal(a.total.cost.fresh, 0, 'no fresh tokens: the component is a priced zero');
  });

  withTemp('cache-priced', (dir) => {
    const roots = rootsIn(dir);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'c3.jsonl'), [
      claudeRec('2026-11-11T16:01:00.000Z', 'k2', { w: 40 }, { model: SONNET, sessionId: 's', cache: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 0 } }),
      claudeRec('2026-11-11T16:03:00.000Z', 'k4', { w: 60 }, { model: SONNET, sessionId: 's' }),
    ]);
    const a = engine.run({ now: NOW, cachePath: null, roots, rateTable: RATES }).snapshot.providers.claude.analytics;
    near(a.total.cost.cacheWrite, 100 * 2.5 / ONE_MILLION);
    assert.equal(a.total.cost.coverage.complete, true);
    assert.equal(a.total.cost.coverage.assumedCacheWriteTokens, 60);
    assert.equal(a.coverage.inconsistentCacheEvents, 0);
    assert.equal(a.coverage.conflicts.cacheDurations, 0);
  });
});

test('efficiency: token shares from tokens, cost shares from complete dollars, null without a denominator', () => {
  withTemp('efficiency', (dir) => {
    const roots = rootsIn(dir);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'e.jsonl'), [
      claudeRec('2026-11-11T16:00:00.000Z', 'e', { f: 100, r: 300, o: 50 }, { model: HAIKU, sessionId: 'e' }),
    ]);
    const a = engine.run({ now: NOW, cachePath: null, roots, rateTable: RATES }).snapshot.providers.claude.analytics;
    assert.equal(a.total.efficiency.cacheReadShare, 0.75);
    near(a.total.efficiency.outputShare, 50 / 450);
    near(a.total.efficiency.cost.cacheReadShare, 3 / 23);
    near(a.total.efficiency.cost.outputShare, 50 / 73);
    // A Codex metric with no dollars: token shares stay, cost shares are null.
    const codex = fixtureRun().snapshot.providers.codex.analytics;
    assert.equal(codex.total.efficiency.cost.cacheReadShare, null);
    assert.equal(codex.total.efficiency.cost.outputShare, null);
    assert.ok(codex.total.efficiency.cacheReadShare > 0);
  });
});

test('Claude records without a model give an unknown row; models with a dated suffix match their key', () => {
  withTemp('dated', (dir) => {
    const roots = rootsIn(dir);
    writeJsonl(path.join(roots.claude, 'projects', 'p', 'd.jsonl'), [
      claudeRec('2026-11-11T16:00:00.000Z', 'x', { f: 1000000 }, { model: 'claude-haiku-5-5-20261101', sessionId: 'd' }),
      claudeRec('2026-11-11T16:01:00.000Z', 'y', { f: 1000000 }, { model: 'claude-sonnet-5-50', sessionId: 'd' }),
    ]);
    const a = engine.run({ now: NOW, cachePath: null, roots, rateTable: RATES }).snapshot.providers.claude.analytics;
    const rows = Object.fromEntries(a.models.map((r) => [r.model, r]));
    assert.equal(rows['claude-haiku-5-5-20261101'].pricingStatus, 'fitted-partial');
    near(rows['claude-haiku-5-5-20261101'].cost.total, 0.1);
    assert.equal(rows['claude-sonnet-5-50'].pricingStatus, null, 'not a dash-bounded suffix of sonnet-5-5');
    assert.equal(rows['claude-sonnet-5-50'].cost.total, null);
  });
});

test('diagnostics text: each provider prints its windows, and its cost notes', () => {
  const text = engine.formatDiagnostics(fixtureRun(), 'mon');
  assert.match(text, /== Claude Code \[available\]/);
  assert.match(text, /== Codex \[available\]/);
  assert.match(text, /cost: Codex has no rates in use; costs are n\/a/);
  assert.match(text, /cost: 69 token\(s\) on unknown models are unpriced/);
  assert.equal(text.split('\n').filter((l) => l.startsWith('1w ')).length, 3, 'one 1w window line per provider');
});

test('CLI argument errors are rejected before any data is read', () => {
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
