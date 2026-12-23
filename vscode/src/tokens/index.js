'use strict';

const os = require('node:os');
const { CACHE_MULTIPLIERS, estimateCost } = require('./rates');
const claude = require('./claude');
const codex = require('./codex');
const grok = require('./grok');

const DAY_MS = 86400000;

const PROVIDER_META = [
  { provider: 'claude', label: 'Claude Code', reader: claude },
  { provider: 'codex', label: 'OpenAI Codex', reader: codex },
  { provider: 'antigravity', label: 'Antigravity', reader: null },
  { provider: 'grok', label: 'Grok', reader: grok },
];

function emptyTotals(costUsd = null, hasUnpriced = false) {
  return {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd,
    hasUnpriced,
  };
}

function normalizeNow(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'string') {
    const parsed = Date.parse(now);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function aggregateRecords(records, windowStart, nowMs) {
  const byModelMap = new Map();

  for (const rec of records) {
    if (!rec || typeof rec.timestampMs !== 'number' || !Number.isFinite(rec.timestampMs)) {
      continue;
    }
    if (rec.timestampMs < windowStart || rec.timestampMs > nowMs) {
      continue;
    }

    const model = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : 'unknown';
    let entry = byModelMap.get(model);
    if (!entry) {
      entry = {
        model,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
      };
      byModelMap.set(model, entry);
    }

    entry.inputTokens += toCount(rec.inputTokens);
    entry.cacheReadTokens += toCount(rec.cacheReadTokens);
    entry.cacheWriteTokens += toCount(rec.cacheWriteTokens);
    entry.outputTokens += toCount(rec.outputTokens);
  }

  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let pricedSum = 0;
  let hasAnyPriced = false;
  let hasUnpriced = false;

  const byModel = [];
  for (const entry of byModelMap.values()) {
    const totalTokens =
      entry.inputTokens + entry.cacheReadTokens + entry.cacheWriteTokens + entry.outputTokens;
    const costUsd = estimateCost(entry.model, entry);
    const modelUnpriced = costUsd === null;

    inputTokens += entry.inputTokens;
    cacheReadTokens += entry.cacheReadTokens;
    cacheWriteTokens += entry.cacheWriteTokens;
    outputTokens += entry.outputTokens;

    if (modelUnpriced) {
      hasUnpriced = true;
    } else {
      pricedSum += costUsd;
      hasAnyPriced = true;
    }

    byModel.push({
      model: entry.model,
      inputTokens: entry.inputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheWriteTokens: entry.cacheWriteTokens,
      outputTokens: entry.outputTokens,
      totalTokens,
      costUsd,
      hasUnpriced: modelUnpriced,
    });
  }

  byModel.sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));

  const totals = {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
    costUsd: byModel.length === 0 ? 0 : hasAnyPriced ? pricedSum : null,
    hasUnpriced,
  };

  return { totals, byModel };
}

function buildWindow(results, windowStart, nowMs) {
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let pricedSum = 0;
  let hasAnyPricedModel = false;
  let hasUnpriced = false;
  let hasAnyModel = false;
  let hasAnyOkProvider = false;

  const providers = results.map((res) => {
    if (res.status !== 'ok') {
      return {
        provider: res.provider,
        label: res.label,
        status: res.status,
        note: res.note || null,
        totals: emptyTotals(null, false),
        byModel: [],
        error: res.error || null,
      };
    }

    hasAnyOkProvider = true;
    const { totals, byModel } = aggregateRecords(res.records, windowStart, nowMs);

    inputTokens += totals.inputTokens;
    cacheReadTokens += totals.cacheReadTokens;
    cacheWriteTokens += totals.cacheWriteTokens;
    outputTokens += totals.outputTokens;

    if (byModel.length > 0) {
      hasAnyModel = true;
      for (const modelRow of byModel) {
        if (modelRow.hasUnpriced) {
          hasUnpriced = true;
        } else {
          pricedSum += modelRow.costUsd;
          hasAnyPricedModel = true;
        }
      }
    }

    return {
      provider: res.provider,
      label: res.label,
      status: 'ok',
      note: res.note || null,
      totals,
      byModel,
      error: null,
    };
  });

  let costUsd;
  if (!hasAnyModel) {
    costUsd = hasAnyOkProvider ? 0 : null;
  } else {
    costUsd = hasAnyPricedModel ? pricedSum : null;
  }

  return {
    providers,
    totals: {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
      costUsd,
      hasUnpriced,
    },
  };
}

/**
 * Aggregate token counts and API cost estimates for today and the last 7 days.
 */
async function getTokenUsage(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const nowMs = normalizeNow(options.now);
  const nowDate = new Date(nowMs);
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const last7dStart = nowMs - 7 * DAY_MS;

  const readerEntries = PROVIDER_META.filter((m) => m.reader !== null);
  const settled = await Promise.allSettled(
    readerEntries.map((m) => m.reader.readTokens({ homeDir, now: nowMs, cutoffMs: last7dStart }))
  );

  const byProvider = new Map();
  readerEntries.forEach((meta, idx) => {
    const outcome = settled[idx];
    if (outcome.status === 'fulfilled' && outcome.value && typeof outcome.value === 'object') {
      const value = outcome.value;
      byProvider.set(meta.provider, {
        provider: meta.provider,
        label: meta.label,
        status: value.status || 'ok',
        note: value.note || null,
        error: value.error || null,
        records: Array.isArray(value.records) ? value.records : [],
      });
    } else {
      byProvider.set(meta.provider, {
        provider: meta.provider,
        label: meta.label,
        status: 'error',
        note: null,
        error: outcome.status === 'rejected' ? 'Provider reader failed' : 'Invalid reader response',
        records: [],
      });
    }
  });

  byProvider.set('antigravity', {
    provider: 'antigravity',
    label: 'Antigravity',
    status: 'unavailable',
    note: 'No token data available',
    error: null,
    records: [],
  });

  const ordered = PROVIDER_META.map((m) => byProvider.get(m.provider));

  return {
    generatedAt: new Date(nowMs).toISOString(),
    cacheRateAssumptions: {
      read: CACHE_MULTIPLIERS.read,
      write: CACHE_MULTIPLIERS.write,
    },
    windows: {
      today: buildWindow(ordered, todayStart, nowMs),
      last7d: buildWindow(ordered, last7dStart, nowMs),
    },
  };
}

module.exports = { getTokenUsage };
