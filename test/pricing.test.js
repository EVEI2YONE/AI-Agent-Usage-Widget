'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  ASSUMPTION,
  RATE_STATUS,
  TOKENS_PER_MILLION,
  loadRateTable,
  parseRateTable,
  priceUsage,
  resolveRate,
  sumPrices,
} = require('../usage-pricing.js');

const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const ONE_MILLION = 1000000;
const DEFAULTS = { cache_read: 0.05, cache_write_5m: 1.25, cache_write_1h: 2.0 };

// Approved rates (CTX-004) in the ledger's source shape. In memory only: no test reads the ledger.
const APPROVED = {
  _comment: 'USD per million tokens. Keys are model-id prefixes (longest match wins).',
  defaultMultipliers: DEFAULTS,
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

const approved = parseRateTable(APPROVED);
const TABLE = approved.table;

function near(actual, expected) {
  assert.equal(typeof actual, 'number', `expected a number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) < 1e-12, `expected ${expected}, got ${actual}`);
}

function absentPath() {
  return path.join(os.tmpdir(), `usage-pricing-absent-${process.pid}-${Date.now()}`, 'absent-rates.json');
}

function withTempDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-pricing-'));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the approved rates parse with no diagnostic and keep status and evidence', () => {
  assert.equal(approved.diagnostic, null);
  const sonnet = resolveRate(TABLE, SONNET);
  assert.equal(sonnet.key, SONNET);
  assert.equal(sonnet.status, RATE_STATUS.FITTED);
  assert.equal(sonnet.evidence, APPROVED[SONNET].evidence);
  const haiku = resolveRate(TABLE, HAIKU);
  assert.equal(haiku.key, HAIKU);
  assert.equal(haiku.status, RATE_STATUS.FITTED_PARTIAL);
  assert.equal(haiku.evidence, APPROVED[HAIKU].evidence);
});

test('resolveRate carries input, output and the default multipliers for both models', () => {
  assert.deepEqual(resolveRate(TABLE, SONNET).rate, {
    input: 2,
    output: 10,
    multipliers: { cache_read: 0.05, cache_write_5m: 1.25, cache_write_1h: 2 },
  });
  assert.deepEqual(resolveRate(TABLE, HAIKU).rate, {
    input: 0.1,
    output: 0.5,
    multipliers: { cache_read: 0.05, cache_write_5m: 1.25, cache_write_1h: 2 },
  });
});

test('a dated suffix matches its key at a dash boundary', () => {
  assert.equal(resolveRate(TABLE, 'claude-sonnet-5-5-20261101').key, SONNET);
  assert.equal(resolveRate(TABLE, 'claude-haiku-5-5-20261101').key, HAIKU);
  assert.equal(resolveRate(TABLE, SONNET).key, SONNET);
});

test('claude-sonnet-5-50 matches no rate because -50 is not a dash-bounded suffix', () => {
  assert.equal(resolveRate(TABLE, 'claude-sonnet-5-50'), null);
  assert.deepEqual(priceUsage(TABLE, 'claude-sonnet-5-50', { input: ONE_MILLION }), {
    usd: null,
    priced: false,
    assumption: null,
    status: null,
  });
});

test('shorter ids, other families and non-string models match no rate', () => {
  assert.equal(resolveRate(TABLE, 'claude-sonnet-5'), null);
  assert.equal(resolveRate(TABLE, 'claude-opus-5-5'), null);
  assert.equal(resolveRate(TABLE, 'gpt-5'), null);
  assert.equal(resolveRate(TABLE, undefined), null);
});

test('the longest matching key wins', () => {
  const { table } = parseRateTable({
    defaultMultipliers: DEFAULTS,
    'claude-sonnet-5': { input: 1, output: 5, status: 'assumed' },
    [SONNET]: { input: 2, output: 10, status: 'fitted' },
  });
  assert.equal(resolveRate(table, 'claude-sonnet-5-20260101').key, 'claude-sonnet-5');
  assert.equal(resolveRate(table, 'claude-sonnet-5-5-20261101').key, SONNET);
  assert.equal(resolveRate(table, SONNET).key, SONNET);
});

test('only Claude models are priced, even when a table lists another family', () => {
  const { table } = parseRateTable({
    defaultMultipliers: DEFAULTS,
    'gpt-5': { input: 1, output: 1, status: 'assumed' },
  });
  assert.equal(resolveRate(table, 'gpt-5-mini'), null);
  assert.equal(priceUsage(table, 'gpt-5', { input: ONE_MILLION }).usd, null);
});

test('an unpriced entry keeps its longest match unpriced', () => {
  const { table } = parseRateTable({
    defaultMultipliers: DEFAULTS,
    'claude-sonnet-5': { input: 2, output: 10, status: 'fitted' },
    'claude-sonnet-5-preview': { status: 'unpriced' },
  });
  const preview = resolveRate(table, 'claude-sonnet-5-preview-1');
  assert.equal(preview.key, 'claude-sonnet-5-preview');
  assert.equal(preview.rate, null);
  assert.deepEqual(priceUsage(table, 'claude-sonnet-5-preview-1', { input: 1 }), {
    usd: null,
    priced: false,
    assumption: null,
    status: RATE_STATUS.UNPRICED,
  });
  near(priceUsage(table, 'claude-sonnet-5-1', { input: ONE_MILLION }).usd, 2);
});

test('fresh input and output price per million tokens at each model rate', () => {
  near(priceUsage(TABLE, SONNET, { input: ONE_MILLION }).usd, 2);
  near(priceUsage(TABLE, SONNET, { output: ONE_MILLION }).usd, 10);
  near(priceUsage(TABLE, HAIKU, { input: ONE_MILLION }).usd, 0.1);
  near(priceUsage(TABLE, HAIKU, { output: ONE_MILLION }).usd, 0.5);
});

test('cache read and 5m/1h writes price at the input rate times the ledger multipliers', () => {
  near(priceUsage(TABLE, SONNET, { cacheRead: ONE_MILLION }).usd, 0.1);
  near(priceUsage(TABLE, SONNET, { cacheWrite5m: ONE_MILLION }).usd, 2.5);
  near(priceUsage(TABLE, SONNET, { cacheWrite1h: ONE_MILLION }).usd, 4);
  near(priceUsage(TABLE, HAIKU, { cacheRead: ONE_MILLION }).usd, 0.005);
  near(priceUsage(TABLE, HAIKU, { cacheWrite5m: ONE_MILLION }).usd, 0.125);
  near(priceUsage(TABLE, HAIKU, { cacheWrite1h: ONE_MILLION }).usd, 0.2);
});

test('an event sums its five priced components', () => {
  const sonnet = priceUsage(TABLE, SONNET, {
    input: 1000,
    output: 500,
    cacheRead: 2000,
    cacheWrite5m: 300,
    cacheWrite1h: 100,
  });
  assert.equal(sonnet.priced, true);
  near(sonnet.usd, 0.00835);
  near(priceUsage(TABLE, HAIKU, {
    input: ONE_MILLION,
    output: ONE_MILLION,
    cacheRead: ONE_MILLION,
    cacheWrite5m: ONE_MILLION,
    cacheWrite1h: ONE_MILLION,
  }).usd, 0.93);
});

test('per-model multipliers merge over the defaults key by key', () => {
  const { table } = parseRateTable({
    defaultMultipliers: DEFAULTS,
    'claude-test-1': { input: 4, output: 8, status: 'assumed', multipliers: { cache_read: 0.1 } },
  });
  assert.deepEqual(resolveRate(table, 'claude-test-1-x').rate.multipliers, {
    cache_read: 0.1,
    cache_write_5m: 1.25,
    cache_write_1h: 2,
  });
  near(priceUsage(table, 'claude-test-1', { cacheRead: ONE_MILLION }).usd, 0.4);
  near(priceUsage(table, 'claude-test-1', { cacheWrite5m: ONE_MILLION }).usd, 5);
  near(priceUsage(table, 'claude-test-1', { cacheWrite1h: ONE_MILLION }).usd, 8);
});

test('unsplit legacy cache writes price as 5m and flag the assumption', () => {
  const legacy = priceUsage(TABLE, SONNET, { cacheWriteLegacy: ONE_MILLION });
  near(legacy.usd, 2.5);
  assert.equal(legacy.assumption, ASSUMPTION.LEGACY_5M_WRITE);
  assert.equal(legacy.assumption, 'legacy-5m-write');
  assert.equal(priceUsage(TABLE, SONNET, { cacheWrite5m: ONE_MILLION }).assumption, null);
  const unpriced = priceUsage(TABLE, 'gpt-5', { cacheWriteLegacy: 10 });
  assert.equal(unpriced.usd, null);
  assert.equal(unpriced.assumption, ASSUMPTION.LEGACY_5M_WRITE);
});

test('zero tokens cost zero and count as priced for any model', () => {
  assert.deepEqual(priceUsage(TABLE, SONNET, {}), {
    usd: 0,
    priced: true,
    assumption: null,
    status: RATE_STATUS.FITTED,
  });
  assert.deepEqual(priceUsage(TABLE, HAIKU, { input: 0, output: 0, cacheRead: 0 }), {
    usd: 0,
    priced: true,
    assumption: null,
    status: RATE_STATUS.FITTED_PARTIAL,
  });
  assert.deepEqual(priceUsage(TABLE, 'gpt-5', { input: 0 }), {
    usd: 0,
    priced: true,
    assumption: null,
    status: null,
  });
});

test('unknown or non-Claude models with tokens are unpriced, not zero', () => {
  for (const model of ['gpt-5', 'claude-opus-5', undefined]) {
    assert.deepEqual(priceUsage(TABLE, model, { output: 10 }), {
      usd: null,
      priced: false,
      assumption: null,
      status: null,
    });
  }
});

test('a priced model with zero-valued components prices those components at zero', () => {
  const { table } = parseRateTable({
    defaultMultipliers: DEFAULTS,
    'claude-free-1': { input: 0, output: 0, status: 'assumed' },
  });
  assert.deepEqual(priceUsage(table, 'claude-free-1', { input: ONE_MILLION, cacheWrite1h: 5 }), {
    usd: 0,
    priced: true,
    assumption: null,
    status: RATE_STATUS.ASSUMED,
  });
});

test('missing and invalid token fields count as zero', () => {
  assert.deepEqual(
    priceUsage(TABLE, SONNET, { input: -5, output: NaN, cacheRead: Infinity, cacheWrite5m: '7' }),
    { usd: 0, priced: true, assumption: null, status: RATE_STATUS.FITTED },
  );
  near(priceUsage(TABLE, SONNET, { output: ONE_MILLION }).usd, 10);
});

test('sumPrices is complete only when every result is priced', () => {
  const sonnet = priceUsage(TABLE, SONNET, { input: ONE_MILLION });
  const haiku = priceUsage(TABLE, HAIKU, { input: ONE_MILLION });
  const unpriced = priceUsage(TABLE, 'gpt-5', { input: 1 });
  const allPriced = sumPrices([sonnet, haiku]);
  assert.equal(allPriced.complete, true);
  near(allPriced.usd, 2.1);
  assert.deepEqual(sumPrices([sonnet, unpriced]), { usd: null, complete: false });
  assert.deepEqual(sumPrices([]), { usd: 0, complete: true });
});

test('no intermediate rounding: sub-micro-dollar costs keep their value through sums', () => {
  const one = priceUsage(TABLE, HAIKU, { input: 1 });
  near(one.usd, 1e-7);
  near(sumPrices([one, one]).usd, 2e-7);
  near(priceUsage(TABLE, SONNET, { input: 1, output: 1 }).usd, 1.2e-5);
});

test('the USD-per-million divisor and the status and assumption names are fixed', () => {
  assert.equal(TOKENS_PER_MILLION, ONE_MILLION);
  assert.deepEqual(Object.values(RATE_STATUS), ['fitted', 'fitted-partial', 'assumed', 'unpriced']);
  assert.equal(ASSUMPTION.LEGACY_5M_WRITE, 'legacy-5m-write');
});

const INVALID_TABLES = {
  'a root array': [],
  'defaults missing a multiplier': {
    defaultMultipliers: { cache_read: 0.05, cache_write_5m: 1.25 },
  },
  'an unknown default multiplier key': {
    defaultMultipliers: { ...DEFAULTS, cache_write_2h: 3 },
  },
  'a negative default multiplier': {
    defaultMultipliers: { ...DEFAULTS, cache_read: -0.05 },
  },
  'an unknown status': {
    defaultMultipliers: DEFAULTS,
    [SONNET]: { input: 2, output: 10, status: 'guessed' },
  },
  'a missing input rate': {
    defaultMultipliers: DEFAULTS,
    [SONNET]: { output: 10, status: 'fitted' },
  },
  'a non-numeric output rate': {
    defaultMultipliers: DEFAULTS,
    [SONNET]: { input: 2, output: '10', status: 'fitted' },
  },
  'non-string evidence': {
    defaultMultipliers: DEFAULTS,
    [SONNET]: { input: 2, output: 10, status: 'fitted', evidence: 5 },
  },
  'an unknown per-model multiplier key': {
    defaultMultipliers: DEFAULTS,
    [SONNET]: { input: 2, output: 10, status: 'fitted', multipliers: { cache_write_2h: 3 } },
  },
  'an empty model key': {
    defaultMultipliers: DEFAULTS,
    '': { input: 2, output: 10, status: 'fitted' },
  },
  'one bad entry among good ones': {
    defaultMultipliers: DEFAULTS,
    [SONNET]: { input: 2, output: 10, status: 'fitted' },
    [HAIKU]: { input: -1, output: 0.5, status: 'fitted-partial' },
  },
};

for (const [label, raw] of Object.entries(INVALID_TABLES)) {
  test(`parseRateTable rejects ${label} as an empty table with a diagnostic`, () => {
    const parsed = parseRateTable(raw);
    assert.equal(typeof parsed.diagnostic, 'string');
    assert.deepEqual(parsed.table.models, []);
    assert.equal(resolveRate(parsed.table, SONNET), null);
    assert.equal(priceUsage(parsed.table, SONNET, { input: 1 }).usd, null);
  });
}

test('a missing rate file gives an empty table and a diagnostic, without throwing', () => {
  const { table, diagnostic } = loadRateTable(absentPath());
  assert.match(diagnostic, /rate table not found: absent-rates\.json/);
  assert.deepEqual(table.models, []);
  assert.equal(resolveRate(table, SONNET), null);
  assert.equal(priceUsage(table, SONNET, { input: 1 }).usd, null);
});

test('a missing path argument gives an empty table and a diagnostic', () => {
  const loaded = loadRateTable(undefined);
  assert.equal(typeof loaded.diagnostic, 'string');
  assert.deepEqual(loaded.table.models, []);
});

test('an unreadable path gives an empty table and a diagnostic', () => {
  const loaded = loadRateTable(os.tmpdir());
  assert.equal(typeof loaded.diagnostic, 'string');
  assert.deepEqual(loaded.table.models, []);
});

test('loading and pricing never ask for the home directory', () => {
  const homedir = os.homedir;
  os.homedir = () => {
    throw new Error('the home directory must not be read');
  };
  try {
    const loaded = loadRateTable(absentPath());
    assert.deepEqual(loaded.table.models, []);
    near(priceUsage(TABLE, SONNET, { input: ONE_MILLION }).usd, 2);
  } finally {
    os.homedir = homedir;
  }
});

test('loadRateTable reads a file in the source shape and tolerates a byte order mark', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'rates.json');
    fs.writeFileSync(file, `﻿${JSON.stringify(APPROVED)}`, 'utf8');
    const loaded = loadRateTable(file);
    assert.equal(loaded.diagnostic, null);
    assert.equal(resolveRate(loaded.table, SONNET).status, RATE_STATUS.FITTED);
    near(priceUsage(loaded.table, HAIKU, { output: ONE_MILLION }).usd, 0.5);
  });
});

test('loadRateTable diagnoses unparseable and misshapen files without throwing', () => {
  withTempDir((dir) => {
    const broken = path.join(dir, 'broken-rates.json');
    fs.writeFileSync(broken, '{ "claude-sonnet-5-5": ', 'utf8');
    const fromBrokenJson = loadRateTable(broken);
    assert.match(fromBrokenJson.diagnostic, /not valid JSON: broken-rates\.json/);
    assert.deepEqual(fromBrokenJson.table.models, []);

    const misshapen = path.join(dir, 'misshapen-rates.json');
    fs.writeFileSync(misshapen, JSON.stringify({ [SONNET]: { input: 2, output: 10, status: 'fitted' } }), 'utf8');
    const fromMisshapen = loadRateTable(misshapen);
    assert.match(fromMisshapen.diagnostic, /misshapen-rates\.json: defaultMultipliers must be an object/);
    assert.equal(resolveRate(fromMisshapen.table, SONNET), null);
  });
});
