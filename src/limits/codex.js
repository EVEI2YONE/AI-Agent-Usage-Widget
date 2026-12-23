'use strict';

const path = require('node:path');
const {
  normalizeOptions,
  conciseError,
  parseResetTimestamp,
  makeWindow,
  makeSnapshot,
  findFilesRecursive,
  readLastMatchingLine,
} = require('./shared');

const PROVIDER = 'codex';
const LABEL = 'OpenAI Codex';
const ROLLOUT_RE = /^rollout-.*\.jsonl$/i;

function formatWindowDuration(minutes) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) {
    return null;
  }
  if (minutes % 10080 === 0) {
    const weeks = minutes / 10080;
    return weeks === 1 ? 'Weekly' : `${weeks}-week`;
  }
  if (minutes % 1440 === 0) {
    return `${minutes / 1440}d`;
  }
  if (minutes % 60 === 0) {
    return `${minutes / 60}h`;
  }
  return `${Math.round(minutes)}m`;
}

function extractRateLimitsFromLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  const rl = obj && obj.payload && obj.payload.rate_limits;
  if (!rl || typeof rl !== 'object') {
    return null;
  }
  const copySlot = (slot) => {
    if (!slot || typeof slot !== 'object') {
      return null;
    }
    return {
      used_percent: slot.used_percent,
      window_minutes: slot.window_minutes,
      resets_at: slot.resets_at,
    };
  };
  return {
    plan_type: typeof rl.plan_type === 'string' && rl.plan_type ? rl.plan_type : null,
    primary: copySlot(rl.primary),
    secondary: copySlot(rl.secondary),
  };
}

function mapRateLimitSlot(slotId, slot, nowMs) {
  if (!slot || typeof slot !== 'object') {
    return null;
  }
  if (typeof slot.used_percent !== 'number' || !Number.isFinite(slot.used_percent)) {
    return null;
  }
  const used = slot.used_percent;
  const reset = parseResetTimestamp(slot.resets_at, 'seconds');
  const stale = Boolean(reset && reset.ms <= nowMs);
  const duration = formatWindowDuration(
    typeof slot.window_minutes === 'number' ? slot.window_minutes : NaN
  );
  const baseLabel = slotId === 'primary' ? 'Primary' : 'Secondary';
  const label = duration ? `${baseLabel} (${duration})` : baseLabel;

  return makeWindow({
    id: slotId,
    label,
    usedPercent: stale ? 0 : used,
    resetText: reset ? reset.iso : null,
    resetAt: reset ? reset.iso : null,
    stale,
    detail: null,
  });
}

async function getLimits(options) {
  const opts = normalizeOptions(options);
  const sessionsDir = path.join(opts.homeDir, '.codex', 'sessions');
  const files = await findFilesRecursive(sessionsDir, (name) => ROLLOUT_RE.test(name));

  if (files.length === 0) {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'unavailable',
      fetchedAt: opts.fetchedAt,
      sourceAgeSec: null,
      error: 'No Codex rollout files found',
    });
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
  const newest = files[0];
  const sourceAgeSec = Math.max(0, Math.round((opts.nowMs - newest.mtimeMs) / 1000));

  let rateLimits;
  try {
    rateLimits = await readLastMatchingLine(newest.path, extractRateLimitsFromLine);
  } catch (err) {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'error',
      fetchedAt: opts.fetchedAt,
      sourceAgeSec,
      error: conciseError(err, 'Failed to read Codex rollout file'),
    });
  }

  if (!rateLimits) {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'unavailable',
      fetchedAt: opts.fetchedAt,
      sourceAgeSec,
      error: 'No rate limits found in newest Codex rollout',
    });
  }

  const windows = [];
  for (const slotId of ['primary', 'secondary']) {
    const win = mapRateLimitSlot(slotId, rateLimits[slotId], opts.nowMs);
    if (win) {
      windows.push(win);
    }
  }

  if (windows.length === 0) {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'error',
      plan: rateLimits.plan_type,
      fetchedAt: opts.fetchedAt,
      sourceAgeSec,
      error: 'Codex rate limits contained no valid windows',
    });
  }

  return makeSnapshot({
    provider: PROVIDER,
    label: LABEL,
    status: 'ok',
    plan: rateLimits.plan_type,
    fetchedAt: opts.fetchedAt,
    sourceAgeSec,
    windows,
    error: null,
  });
}

module.exports = { getLimits };
