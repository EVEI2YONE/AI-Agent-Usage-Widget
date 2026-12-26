'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCHEMA_VERSION = 2;
const SNAPSHOT_DIR_NAME = '.agent-usage';
const SNAPSHOT_FILE_NAME = 'usage.json';
const RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const DEFAULT_RETRY_DELAYS_MS = [25, 50, 100, 200];

let tempSeq = 0;
const writeQueues = new Map();

function getSnapshotPath(homeDir) {
  const base = typeof homeDir === 'string' && homeDir ? homeDir : os.homedir();
  return path.join(base, SNAPSHOT_DIR_NAME, SNAPSHOT_FILE_NAME);
}

const AGENT_POOLS = Object.freeze([
  { provider: 'claude', agent: 'claude', pool: 'default' },
  { provider: 'codex', agent: 'codex', pool: 'default' },
  { provider: 'antigravity', agent: 'agy', pool: 'gemini' },
  { provider: 'antigravity', agent: 'agy', pool: 'claude-gpt' },
  { provider: 'grok', agent: 'grok', pool: 'default' },
]);

const FIVE_HOUR_RE = /\b(5h|5-hour|5 hour|five[- ]hour)\b/i;
const WEEKLY_RE = /\bweek(ly)?\b/i;
const ALL_MODELS_RE = /\ball\s+models\b/i;
const GEMINI_RE = /\bgemini\b/i;
const CLAUDE_GPT_RE = /\b(claude|gpt)\b/i;

function resolveNowMs(now, fallbackIso) {
  if (typeof now === 'number' && Number.isFinite(now)) {
    return now;
  }
  if (now instanceof Date && Number.isFinite(now.getTime())) {
    return now.getTime();
  }
  if (typeof now === 'string' && now.trim()) {
    const parsed = Date.parse(now.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  if (typeof fallbackIso === 'string' && fallbackIso.trim()) {
    const parsed = Date.parse(fallbackIso.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return Date.now();
}

function parseResetMs(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) {
    return null;
  }
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() <= 1970) {
    return null;
  }
  return ms;
}

function roundRemaining(usedPercent) {
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) {
    return null;
  }
  const used = Math.min(100, Math.max(0, usedPercent));
  const remaining = Math.min(100, Math.max(0, 100 - used));
  return Math.round(remaining * 100) / 100;
}

function pickMinRemaining(current, value) {
  if (value === null) {
    return current;
  }
  if (current === null) {
    return value;
  }
  return Math.min(current, value);
}

function getAgyPool(win) {
  const id = typeof win.id === 'string' ? win.id : '';
  const label = typeof win.label === 'string' ? win.label : '';
  if (GEMINI_RE.test(id) || (!CLAUDE_GPT_RE.test(id) && GEMINI_RE.test(label))) {
    return 'gemini';
  }
  if (CLAUDE_GPT_RE.test(id) || CLAUDE_GPT_RE.test(label)) {
    return 'claude-gpt';
  }
  return null;
}

function classifyWindowSlot(provider, win) {
  const id = typeof win.id === 'string' ? win.id : '';
  const label = typeof win.label === 'string' ? win.label : '';
  const combined = `${id} ${label}`;

  if (provider === 'claude') {
    if (id === 'session' || FIVE_HOUR_RE.test(combined)) {
      return 'fiveHour';
    }
    if (
      id === 'weekly' ||
      id === 'week-all-models' ||
      (WEEKLY_RE.test(combined) && ALL_MODELS_RE.test(combined))
    ) {
      return 'weekly';
    }
    if (/^week\b/i.test(id) || WEEKLY_RE.test(combined)) {
      return 'tightestOnly';
    }
    return 'other';
  }

  if (provider === 'codex') {
    if (FIVE_HOUR_RE.test(label)) {
      return 'fiveHour';
    }
    if (/\(weekly\)/i.test(label) || (/\bweekly\b/i.test(label) && !/\b\d+-week\b/i.test(label))) {
      return 'weekly';
    }
    if (/\([^)]+\)/.test(label)) {
      return 'other';
    }
    if (id === 'primary') {
      return 'fiveHour';
    }
    if (id === 'secondary') {
      return 'weekly';
    }
    return 'other';
  }

  if (provider === 'antigravity') {
    if (FIVE_HOUR_RE.test(combined)) {
      return 'fiveHour';
    }
    if (WEEKLY_RE.test(combined)) {
      return 'weekly';
    }
    return 'other';
  }

  return 'other';
}

function normalizePoolWindow(provider, win, nowMs) {
  if (!win || typeof win !== 'object') {
    return null;
  }
  const rawResetAt =
    typeof win.resetAt === 'string' && win.resetAt.trim() ? win.resetAt.trim() : null;
  const resetMs = parseResetMs(rawResetAt);
  const resetText =
    typeof win.resetText === 'string' && win.resetText.trim() ? win.resetText.trim() : null;
  const isStale = Boolean(win.stale) || (resetMs !== null && resetMs <= nowMs);
  const remaining = isStale ? null : roundRemaining(win.usedPercent);
  const id = typeof win.id === 'string' && win.id ? win.id : null;
  return {
    id,
    slot: classifyWindowSlot(provider, win),
    isStale,
    remaining,
    resetAt: resetMs !== null ? rawResetAt : null,
    resetText,
  };
}

function buildAgents(limits, options = {}) {
  const list = Array.isArray(limits) ? limits : [];
  const opts = options && typeof options === 'object' ? options : {};
  const nowMs = resolveNowMs(opts.now, opts.updatedAt);

  const byProvider = new Map();
  for (const item of list) {
    if (item && typeof item === 'object' && typeof item.provider === 'string' && item.provider) {
      byProvider.set(item.provider, item);
    }
  }

  return AGENT_POOLS.map(({ provider, agent, pool }) => {
    const snap = byProvider.get(provider);
    const asOf =
      snap && typeof snap.fetchedAt === 'string' && snap.fetchedAt.trim()
        ? snap.fetchedAt.trim()
        : null;

    if (!snap || snap.status !== 'ok' || !Array.isArray(snap.windows)) {
      return {
        agent,
        pool,
        available: null,
        fiveHourRemainingPercent: null,
        weeklyRemainingPercent: null,
        otherRemainingPercent: null,
        tightestRemainingPercent: null,
        tightestWindow: null,
        resetsAt: null,
        resetText: null,
        stale: true,
        asOf,
      };
    }

    const poolWindows = [];
    for (const rawWin of snap.windows) {
      if (!rawWin || typeof rawWin !== 'object') {
        continue;
      }
      if (provider === 'antigravity' && getAgyPool(rawWin) !== pool) {
        continue;
      }
      const normalized = normalizePoolWindow(provider, rawWin, nowMs);
      if (normalized) {
        poolWindows.push(normalized);
      }
    }

    if (poolWindows.length === 0) {
      return {
        agent,
        pool,
        available: null,
        fiveHourRemainingPercent: null,
        weeklyRemainingPercent: null,
        otherRemainingPercent: null,
        tightestRemainingPercent: null,
        tightestWindow: null,
        resetsAt: null,
        resetText: null,
        stale: true,
        asOf,
      };
    }

    let fiveHourRemainingPercent = null;
    let weeklyRemainingPercent = null;
    let otherRemainingPercent = null;
    let tightest = null;
    let firstStale = null;
    let hasStale = false;
    let hasZero = false;
    let freshCount = 0;

    for (const win of poolWindows) {
      if (win.isStale) {
        hasStale = true;
        if (!firstStale) {
          firstStale = win;
        }
        continue;
      }
      if (win.remaining === null) {
        continue;
      }

      freshCount += 1;
      if (win.remaining === 0) {
        hasZero = true;
      }

      if (win.slot === 'fiveHour') {
        fiveHourRemainingPercent = pickMinRemaining(fiveHourRemainingPercent, win.remaining);
      } else if (win.slot === 'weekly') {
        weeklyRemainingPercent = pickMinRemaining(weeklyRemainingPercent, win.remaining);
      } else if (win.slot === 'other') {
        otherRemainingPercent = pickMinRemaining(otherRemainingPercent, win.remaining);
      }

      if (!tightest || win.remaining < tightest.remaining) {
        tightest = win;
      }
    }

    const stale = hasStale || freshCount === 0;
    let available;
    if (hasZero) {
      available = false;
    } else if (stale) {
      available = null;
    } else {
      available = true;
    }

    const resetSource = tightest || firstStale;

    return {
      agent,
      pool,
      available,
      fiveHourRemainingPercent,
      weeklyRemainingPercent,
      otherRemainingPercent,
      tightestRemainingPercent: tightest ? tightest.remaining : null,
      tightestWindow: tightest ? tightest.id : null,
      resetsAt: resetSource ? resetSource.resetAt : null,
      resetText: resetSource ? resetSource.resetText : null,
      stale,
      asOf,
    };
  });
}

function buildSnapshot(data = {}, options = {}) {
  const src = data && typeof data === 'object' ? data : {};
  const opts = options && typeof options === 'object' ? options : {};

  const updatedAt =
    typeof opts.updatedAt === 'string' && opts.updatedAt
      ? opts.updatedAt
      : typeof src.updatedAt === 'string' && src.updatedAt
        ? src.updatedAt
        : new Date().toISOString();

  const rawInterval = src.refreshIntervalMinutes;
  const refreshIntervalMinutes =
    typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval > 0
      ? rawInterval
      : null;

  const limitsUpdatedAt =
    typeof src.limitsUpdatedAt === 'string' && src.limitsUpdatedAt
      ? src.limitsUpdatedAt
      : null;

  const tokensUpdatedAt =
    typeof src.tokensUpdatedAt === 'string' && src.tokensUpdatedAt
      ? src.tokensUpdatedAt
      : null;

  const limits = Array.isArray(src.limits) ? src.limits : [];
  const tokens =
    src.tokens && typeof src.tokens === 'object' && !Array.isArray(src.tokens)
      ? src.tokens
      : null;
  const nowMs = resolveNowMs(opts.now, updatedAt);
  const agents = buildAgents(limits, { now: nowMs });

  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt,
    refreshIntervalMinutes,
    limitsUpdatedAt,
    tokensUpdatedAt,
    agents,
    limits,
    tokens,
  };
}

function queueKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function writeSnapshot(data, options = {}) {
  try {
    const opts = options && typeof options === 'object' ? options : {};
    const targetPath = getSnapshotPath(opts.homeDir);
    const dir = path.dirname(targetPath);
    const fsp = opts.fs || fs.promises;
    const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
    const retryDelaysMs = Array.isArray(opts.retryDelaysMs)
      ? opts.retryDelaysMs
      : DEFAULT_RETRY_DELAYS_MS;
    const maxRetries =
      typeof opts.maxRetries === 'number' &&
      Number.isFinite(opts.maxRetries) &&
      opts.maxRetries >= 0
        ? Math.floor(opts.maxRetries)
        : retryDelaysMs.length;

    const payload = buildSnapshot(data, opts);
    const json = JSON.stringify(payload, null, 2) + '\n';
    const key = queueKey(targetPath);

    const run = async () => {
      tempSeq += 1;
      const tmpPath = path.join(dir, `${path.basename(targetPath)}.${process.pid}.${tempSeq}.tmp`);
      let attemptedWrite = false;
      try {
        await fsp.mkdir(dir, { recursive: true });
        attemptedWrite = true;
        await fsp.writeFile(tmpPath, json, 'utf8');

        let attempt = 0;
        while (true) {
          try {
            await fsp.rename(tmpPath, targetPath);
            return { ok: true, path: targetPath, attempts: attempt + 1 };
          } catch (err) {
            if (RETRYABLE_CODES.has(err && err.code) && attempt < maxRetries) {
              const delay = retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] || 0;
              attempt += 1;
              if (delay > 0) {
                await sleep(delay);
              }
              continue;
            }
            throw err;
          }
        }
      } catch (err) {
        if (attemptedWrite) {
          try {
            await fsp.unlink(tmpPath);
          } catch {
            // Ignore cleanup failures.
          }
        }
        return { ok: false, path: targetPath, error: err };
      }
    };

    const prev = writeQueues.get(key) || Promise.resolve();
    const current = prev.then(run, run);
    const tail = current.catch(() => {});
    writeQueues.set(key, tail);
    tail.finally(() => {
      if (writeQueues.get(key) === tail) {
        writeQueues.delete(key);
      }
    });
    return current;
  } catch (err) {
    return Promise.resolve({ ok: false, path: null, error: err });
  }
}

module.exports = {
  SCHEMA_VERSION,
  SNAPSHOT_DIR_NAME,
  SNAPSHOT_FILE_NAME,
  getSnapshotPath,
  buildAgents,
  buildSnapshot,
  writeSnapshot,
};
