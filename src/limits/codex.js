'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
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
const MAX_ROLLOUTS_SCANNED = 10;
const MAX_APP_SERVER_BUFFER = 2 * 1024 * 1024;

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

// The desktop app installs codex.exe under a per-version hash folder.
async function findCodexExe(homeDir) {
  const binDir = path.join(homeDir, 'AppData', 'Local', 'OpenAI', 'Codex', 'bin');
  let names;
  try {
    names = await fs.promises.readdir(binDir);
  } catch {
    return null;
  }
  let newest = null;
  for (const name of names) {
    const exePath = path.join(binDir, name, 'codex.exe');
    try {
      const { mtimeMs } = await fs.promises.stat(exePath);
      if (!newest || mtimeMs > newest.mtimeMs) {
        newest = { path: exePath, mtimeMs };
      }
    } catch {
      // Not a Codex version folder.
    }
  }
  return newest && newest.path;
}

// Asks `codex app-server` for the account's current limits; resolves null on any failure.
function queryAppServer(spawnFn, exePath, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(exePath, ['app-server'], {
        cwd,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }

    let buffer = '';
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.destroy();
      } catch {
        // Ignore stream cleanup errors.
      }
      try {
        child.stdout.destroy();
      } catch {
        // Ignore stream cleanup errors.
      }
      try {
        child.kill();
      } catch {
        // Ignore process cleanup errors.
      }
      if (typeof child.unref === 'function') {
        child.unref();
      }
      resolve(result);
    };
    const send = (message) => {
      if (settled) {
        return;
      }
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch {
        finish(null);
      }
    };
    const handleLine = (line) => {
      if (!line.trim()) {
        return;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!message) {
        return;
      }
      if (message.id === 1) {
        if (message.error) {
          finish(null);
          return;
        }
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else if (message.id === 2) {
        finish(message.result || null);
      }
    };

    timer = setTimeout(() => finish(null), timeoutMs);
    child.on('error', () => finish(null));
    child.on('close', () => {
      if (!settled && buffer) {
        handleLine(buffer);
      }
      finish(null);
    });
    child.stdin.on('error', () => finish(null));
    child.stdout.on('error', () => finish(null));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) {
        return;
      }
      buffer += chunk;
      if (buffer.length > MAX_APP_SERVER_BUFFER) {
        finish(null);
        return;
      }
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        handleLine(line);
        if (settled) {
          break;
        }
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'agent-usage-widget', version: '0.1.0' } },
    });
  });
}

function fromAppServer(result) {
  const byId = result && result.rateLimitsByLimitId;
  const rl = (byId && byId.codex) || (result && result.rateLimits);
  if (!rl || typeof rl !== 'object') {
    return null;
  }
  const copySlot = (slot) =>
    slot && typeof slot === 'object'
      ? {
          used_percent: slot.usedPercent,
          window_minutes: slot.windowDurationMins,
          resets_at: slot.resetsAt,
        }
      : null;
  return {
    plan_type: typeof rl.planType === 'string' && rl.planType ? rl.planType : null,
    primary: copySlot(rl.primary),
    secondary: copySlot(rl.secondary),
  };
}

function mapWindows(rateLimits, nowMs) {
  return ['primary', 'secondary']
    .map((slotId) => mapRateLimitSlot(slotId, rateLimits[slotId], nowMs))
    .filter(Boolean);
}

async function getLiveLimits(opts, spawnFn) {
  const exePath = await findCodexExe(opts.homeDir);
  if (!exePath) {
    return null;
  }
  const rateLimits = fromAppServer(
    await queryAppServer(spawnFn, exePath, { cwd: opts.tmpDir, timeoutMs: opts.timeoutMs })
  );
  const windows = rateLimits ? mapWindows(rateLimits, opts.nowMs) : [];
  if (windows.length === 0) {
    return null;
  }
  return makeSnapshot({
    provider: PROVIDER,
    label: LABEL,
    status: 'ok',
    plan: rateLimits.plan_type,
    fetchedAt: opts.fetchedAt,
    windows,
  });
}

async function getLimits(options) {
  const opts = normalizeOptions(options);
  const spawnFn =
    options && typeof options.spawn === 'function' ? options.spawn : childProcess.spawn;
  const live = await getLiveLimits(opts, spawnFn);
  if (live) {
    return live;
  }

  // Offline or signed out: fall back to what the last local sessions recorded.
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

  // A session that has just started has no limits yet, so look further back.
  const scanned = files.slice(0, MAX_ROLLOUTS_SCANNED);
  let rateLimits = null;
  let windows = [];
  let sourceAgeSec = null;
  let invalidMatch = null;
  let firstReadError = null;
  let readErrorCount = 0;

  for (const file of scanned) {
    const fileAgeSec = Math.max(0, Math.round((opts.nowMs - file.mtimeMs) / 1000));
    let candidate;
    try {
      candidate = await readLastMatchingLine(file.path, extractRateLimitsFromLine);
    } catch (err) {
      readErrorCount += 1;
      if (!firstReadError) {
        firstReadError = { err, sourceAgeSec: fileAgeSec };
      }
      continue;
    }
    if (!candidate) {
      continue;
    }
    const candidateWindows = mapWindows(candidate, opts.nowMs);
    if (candidateWindows.length > 0) {
      rateLimits = candidate;
      windows = candidateWindows;
      sourceAgeSec = fileAgeSec;
      break;
    }
    if (!invalidMatch) {
      invalidMatch = { rateLimits: candidate, sourceAgeSec: fileAgeSec };
    }
  }

  if (!rateLimits) {
    if (invalidMatch) {
      return makeSnapshot({
        provider: PROVIDER,
        label: LABEL,
        status: 'error',
        plan: invalidMatch.rateLimits.plan_type,
        fetchedAt: opts.fetchedAt,
        sourceAgeSec: invalidMatch.sourceAgeSec,
        error: 'Codex rate limits contained no valid windows',
      });
    }
    if (readErrorCount === scanned.length && firstReadError) {
      return makeSnapshot({
        provider: PROVIDER,
        label: LABEL,
        status: 'error',
        fetchedAt: opts.fetchedAt,
        sourceAgeSec: firstReadError.sourceAgeSec,
        error: conciseError(firstReadError.err, 'Failed to read Codex rollout file'),
      });
    }
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'unavailable',
      fetchedAt: opts.fetchedAt,
      sourceAgeSec: null,
      error: 'No rate limits found in recent Codex rollouts',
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
