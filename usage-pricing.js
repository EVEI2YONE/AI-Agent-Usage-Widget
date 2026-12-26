'use strict';

/*
 * usage-pricing.js: token-to-USD conversion for Claude models.
 * Node 18 or newer, no dependencies. Costs are estimates, not a bill.
 *
 * Pure functions take normalized token counts and an injected rate table. The
 * only filesystem access is loadRateTable(filePath), which reads the one path it
 * is given. Nothing here reads the home directory. A missing or invalid table is
 * an empty table plus a diagnostic, so every model prices as unpriced (null).
 *
 * Rate table, in the token-report ledger's shape:
 *   {
 *     "_comment": "...",
 *     "defaultMultipliers": { "cache_read": 0.05, "cache_write_5m": 1.25, "cache_write_1h": 2 },
 *     "<model-id prefix>": {
 *       "input": USD per million, "output": USD per million,
 *       "status": "fitted" | "fitted-partial" | "assumed" | "unpriced",
 *       "evidence": "...",
 *       "multipliers": { optional; merged key by key over defaultMultipliers }
 *     }
 *   }
 * Status meanings: fitted (least-squares fit, exact to the reported precision);
 * fitted-partial (fit from input and output only, cache multipliers assumed);
 * assumed (rate not fitted); unpriced (listed with no rate, so a model resolving
 * to it stays null even when a shorter key would match).
 *
 * API (names final; the task return records them):
 *   loadRateTable(filePath)     -> { table, diagnostic }   reads one file; never throws
 *   parseRateTable(raw)         -> { table, diagnostic }   the same validation, no filesystem
 *   resolveRate(table, model)   -> { key, rate, status, evidence } | null
 *       rate is { input, output, multipliers }, or null for an unpriced entry.
 *       Key k matches model m iff m === k or m starts with k + '-'. The longest match wins.
 *   priceUsage(table, model, usage) -> { usd, priced, assumption, status }
 *       usage is { input, output, cacheRead, cacheWrite5m, cacheWrite1h, cacheWriteLegacy }.
 *       Missing, negative or non-finite counts are 0. usd is null when priced is false.
 *       Zero tokens cost 0 for any model. Legacy cache writes price as 5m and set the assumption.
 *   sumPrices(results)          -> { usd, complete }
 *       usd is null unless every result is priced. An empty list sums to 0.
 *
 * Each component is tokens / TOKENS_PER_MILLION x rate x multiplier, summed once
 * per event. Callers sum events. Nothing is rounded.
 */

const fs = require('fs');
const path = require('path');

const TOKENS_PER_MILLION = 1000000;
const CLAUDE_MODEL_PREFIX = 'claude-';
const KEY_SEPARATOR = '-';
const BYTE_ORDER_MARK = '﻿';
const RESERVED_KEYS = Object.freeze(['_comment', 'defaultMultipliers']);

const MULTIPLIER = Object.freeze({
  CACHE_READ: 'cache_read',
  CACHE_WRITE_5M: 'cache_write_5m',
  CACHE_WRITE_1H: 'cache_write_1h',
});
const MULTIPLIER_KEYS = Object.freeze(Object.values(MULTIPLIER));

const RATE_STATUS = Object.freeze({
  FITTED: 'fitted',
  FITTED_PARTIAL: 'fitted-partial',
  ASSUMED: 'assumed',
  UNPRICED: 'unpriced',
});
const RATE_STATUS_VALUES = Object.freeze(Object.values(RATE_STATUS));

const ASSUMPTION = Object.freeze({ LEGACY_5M_WRITE: 'legacy-5m-write' });

const USAGE_FIELDS = Object.freeze([
  'input',
  'output',
  'cacheRead',
  'cacheWrite5m',
  'cacheWrite1h',
  'cacheWriteLegacy',
]);

const EMPTY_TABLE = Object.freeze({ models: Object.freeze([]) });

// ---- validation helpers ------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function invalid(diagnostic) {
  return { table: EMPTY_TABLE, diagnostic };
}

// Returns { value } or { error }.
function readMultipliers(raw, label) {
  if (!isPlainObject(raw)) return { error: `${label} must be an object` };
  const value = {};
  for (const key of Object.keys(raw)) {
    if (!MULTIPLIER_KEYS.includes(key)) return { error: `${label} has unknown key "${key}"` };
    if (!isNonNegativeNumber(raw[key])) {
      return { error: `${label}.${key} must be a non-negative number` };
    }
    value[key] = raw[key];
  }
  return { value };
}

function readDefaultMultipliers(raw) {
  const read = readMultipliers(raw, 'defaultMultipliers');
  if (read.error) return read;
  const missing = MULTIPLIER_KEYS.find((key) => !Object.hasOwn(read.value, key));
  if (missing !== undefined) return { error: `defaultMultipliers lacks ${missing}` };
  return { value: Object.freeze(read.value) };
}

// Returns { value } or { error }. Unpriced entries carry no rate.
function readEntry(key, raw, defaults) {
  if (key.length === 0) return { error: 'a model key is empty' };
  if (!isPlainObject(raw)) return { error: `"${key}" must be an object` };
  if (!RATE_STATUS_VALUES.includes(raw.status)) return { error: `"${key}" has an unknown status` };
  if (raw.evidence !== undefined && typeof raw.evidence !== 'string') {
    return { error: `"${key}".evidence must be a string` };
  }
  const evidence = raw.evidence === undefined ? null : raw.evidence;
  if (raw.status === RATE_STATUS.UNPRICED) {
    return { value: { key, status: raw.status, evidence, input: null, output: null, multipliers: null } };
  }
  if (!isNonNegativeNumber(raw.input) || !isNonNegativeNumber(raw.output)) {
    return { error: `"${key}" needs non-negative numeric input and output` };
  }
  let overrides = {};
  if (raw.multipliers !== undefined) {
    const read = readMultipliers(raw.multipliers, `"${key}".multipliers`);
    if (read.error) return read;
    overrides = read.value;
  }
  return {
    value: {
      key,
      status: raw.status,
      evidence,
      input: raw.input,
      output: raw.output,
      multipliers: Object.freeze({ ...defaults, ...overrides }),
    },
  };
}

// ---- table construction ----------------------------------------------------

// Validates an already-parsed rate table. Any invalid part makes the whole table
// empty, so no model is priced from a partly trusted file.
function parseRateTable(raw) {
  if (!isPlainObject(raw)) return invalid('rate table root must be a JSON object');
  const defaults = readDefaultMultipliers(raw.defaultMultipliers);
  if (defaults.error) return invalid(defaults.error);
  const models = [];
  for (const key of Object.keys(raw)) {
    if (RESERVED_KEYS.includes(key)) continue;
    const entry = readEntry(key, raw[key], defaults.value);
    if (entry.error) return invalid(entry.error);
    models.push(entry.value);
  }
  return { table: Object.freeze({ models: Object.freeze(models) }), diagnostic: null };
}

// Reads one pricing file. Never throws. A missing, unreadable or invalid file
// yields the empty table and a diagnostic naming the file.
function loadRateTable(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    return invalid('rate table path is missing');
  }
  const name = path.basename(filePath);
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    const code = err && err.code ? err.code : 'error';
    return invalid(code === 'ENOENT'
      ? `rate table not found: ${name}`
      : `rate table unreadable (${code}): ${name}`);
  }
  let raw;
  try {
    raw = JSON.parse(text.startsWith(BYTE_ORDER_MARK) ? text.slice(BYTE_ORDER_MARK.length) : text);
  } catch (err) {
    return invalid(`rate table is not valid JSON: ${name}`);
  }
  const parsed = parseRateTable(raw);
  return parsed.diagnostic === null ? parsed : invalid(`${name}: ${parsed.diagnostic}`);
}

// ---- lookup ----------------------------------------------------------------

function matchesKey(model, key) {
  return model === key || model.startsWith(key + KEY_SEPARATOR);
}

// Returns { key, rate, status, evidence } for the longest matching key, or null.
// Only Claude model ids are eligible, whatever the table lists.
function resolveRate(table, model) {
  if (typeof model !== 'string' || !model.startsWith(CLAUDE_MODEL_PREFIX)) return null;
  const models = table && Array.isArray(table.models) ? table.models : [];
  let best = null;
  for (const entry of models) {
    if (!matchesKey(model, entry.key)) continue;
    if (best === null || entry.key.length > best.key.length) best = entry;
  }
  if (best === null) return null;
  const rate = best.status === RATE_STATUS.UNPRICED
    ? null
    : { input: best.input, output: best.output, multipliers: best.multipliers };
  return { key: best.key, rate, status: best.status, evidence: best.evidence };
}

// ---- pricing ---------------------------------------------------------------

function component(tokens, unitRate, multiplier = 1) {
  return (tokens / TOKENS_PER_MILLION) * unitRate * multiplier;
}

function readUsage(usage) {
  const source = isPlainObject(usage) ? usage : {};
  const counts = {};
  for (const field of USAGE_FIELDS) {
    counts[field] = isNonNegativeNumber(source[field]) ? source[field] : 0;
  }
  return counts;
}

// Prices one event's token counts for one model. Zero tokens cost 0 and count as
// priced, since they touch no unpriced tokens.
function priceUsage(table, model, usage) {
  const tokens = readUsage(usage);
  const resolved = resolveRate(table, model);
  const status = resolved === null ? null : resolved.status;
  const assumption = tokens.cacheWriteLegacy > 0 ? ASSUMPTION.LEGACY_5M_WRITE : null;
  const anyTokens = Object.values(tokens).some((count) => count > 0);
  if (!anyTokens) return { usd: 0, priced: true, assumption, status };
  const rate = resolved === null ? null : resolved.rate;
  if (rate === null) return { usd: null, priced: false, assumption, status };
  const m = rate.multipliers;
  const usd =
    component(tokens.input, rate.input) +
    component(tokens.output, rate.output) +
    component(tokens.cacheRead, rate.input, m[MULTIPLIER.CACHE_READ]) +
    component(tokens.cacheWrite5m, rate.input, m[MULTIPLIER.CACHE_WRITE_5M]) +
    component(tokens.cacheWriteLegacy, rate.input, m[MULTIPLIER.CACHE_WRITE_5M]) +
    component(tokens.cacheWrite1h, rate.input, m[MULTIPLIER.CACHE_WRITE_1H]);
  return { usd, priced: true, assumption, status };
}

// Sums priceUsage results. The total is null and complete false when any result
// is unpriced. An empty list sums to 0 and is complete.
function sumPrices(results) {
  let usd = 0;
  let complete = true;
  for (const result of results) {
    if (result && result.priced === true && isNonNegativeNumber(result.usd)) {
      usd += result.usd;
    } else {
      complete = false;
    }
  }
  return { usd: complete ? usd : null, complete };
}

module.exports = {
  TOKENS_PER_MILLION,
  RATE_STATUS,
  MULTIPLIER,
  ASSUMPTION,
  loadRateTable,
  parseRateTable,
  resolveRate,
  priceUsage,
  sumPrices,
};
