'use strict';

// API list prices in USD per 1M input / output tokens.
const RATES = Object.freeze({
  'claude-fable-5-2': Object.freeze({ input: 8, output: 40 }),
  'claude-opus-5-6': Object.freeze({ input: 4, output: 20 }),
  'claude-sonnet-5-6': Object.freeze({ input: 2, output: 10 }),
  'claude-haiku-5-5': Object.freeze({ input: 0.1, output: 0.5 }),
  'gpt-6.3-astra': Object.freeze({ input: 8, output: 40 }),
  'gpt-6.2-astra': Object.freeze({ input: 8, output: 40 }),
  'gpt-6-astra': Object.freeze({ input: 10, output: 50 }),
  'gpt-6.2-sol': Object.freeze({ input: 2, output: 10 }),
  'gpt-6.1-sol': Object.freeze({ input: 2, output: 10 }),
  'gpt-6-sol': Object.freeze({ input: 2, output: 10 }),
  'gpt-6.1-terra': Object.freeze({ input: 1, output: 5 }),
  'gpt-6-luna': Object.freeze({ input: 0.1, output: 0.5 }),
});

// Tolerate a trailing date suffix (-YYYYMMDD or -YYYY-MM-DD).
const DATE_SUFFIX_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

// Unverified cache pricing multipliers relative to input rate; labelled in UI.
const CACHE_MULTIPLIERS = Object.freeze({
  read: 0.1,
  write: 1.25,
});

function toNonNegative(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function lookupRate(model) {
  if (typeof model !== 'string') {
    return null;
  }
  const trimmed = model.trim();
  if (!trimmed) {
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(RATES, trimmed)) {
    return RATES[trimmed];
  }
  const stripped = trimmed.replace(DATE_SUFFIX_RE, '');
  if (stripped !== trimmed && Object.prototype.hasOwnProperty.call(RATES, stripped)) {
    return RATES[stripped];
  }
  return null;
}

/**
 * Estimate API cost in USD from normalized (uncached) token counts.
 * Returns null for unknown models.
 */
function estimateCost(model, counts) {
  const rate = lookupRate(model);
  if (!rate) {
    return null;
  }
  const src = counts || {};
  const inputTokens = toNonNegative(src.inputTokens);
  const cacheReadTokens = toNonNegative(src.cacheReadTokens);
  const cacheWriteTokens = toNonNegative(src.cacheWriteTokens);
  const outputTokens = toNonNegative(src.outputTokens);

  return (
    (inputTokens * rate.input +
      cacheReadTokens * rate.input * CACHE_MULTIPLIERS.read +
      cacheWriteTokens * rate.input * CACHE_MULTIPLIERS.write +
      outputTokens * rate.output) /
    1000000
  );
}

module.exports = {
  RATES,
  CACHE_MULTIPLIERS,
  estimateCost,
};
