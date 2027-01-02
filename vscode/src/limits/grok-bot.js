'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const {
  normalizeOptions,
  clampPercent,
  conciseError,
  sanitizeSingleLine,
  parseResetTimestamp,
  makeWindow,
  makeSnapshot,
  runExecFile,
} = require('./shared');

const PROVIDER = 'grok-bot';
const LABEL = 'Grok Bot';
const BRIDGE_TIMEOUT_MS = 12000;
const EXACT_RESET_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
const TOKEN_LABELS = [
  ['inputTokens', 'Input tokens'],
  ['outputTokens', 'Output tokens'],
  ['cachedInputTokens', 'Cached input tokens'],
  ['cacheWriteInputTokens', 'Cache write input tokens'],
];

let lastGood = null;

async function readUsage(opts, interactive) {
  const override = process.env.GROKBOT_CLI_PATH?.trim();
  const localAppData = process.env.LOCALAPPDATA;
  const installed = localAppData
    && path.join(localAppData, 'Programs', 'Grok Bot Bridge', 'grokbot.exe');
  const command = override || installed || 'grokbot.exe';
  const timeout = Math.min(opts.timeoutMs, BRIDGE_TIMEOUT_MS);
  const bridgeSeconds = Math.max(1, (timeout - 2000) / 1000);
  const args = ['usage', '--json', '--summary', '--timeout', String(bridgeSeconds)];
  if (interactive) args.push('--activate');
  const execOptions = { cwd: opts.tmpDir, timeout };

  return runExecFile(opts.execFile, command, args, execOptions).catch((err) => {
    if (!override && installed && err?.code === 'ENOENT') {
      return runExecFile(opts.execFile, 'grokbot.exe', args, execOptions);
    }
    throw err;
  });
}

function makeUsageWindow(usage, nowMs) {
  const resetAt = typeof usage.resetAt === 'string' && EXACT_RESET_PATTERN.test(usage.resetAt)
    ? parseResetTimestamp(usage.resetAt)
    : null;
  const resetDate = sanitizeSingleLine(usage.resetDate);
  const resetsIn = sanitizeSingleLine(usage.resetsIn);
  const resetText = resetDate
    ? `on ${resetDate}${resetsIn ? ` (in ${resetsIn})` : ''}`
    : resetsIn ? `in ${resetsIn}` : null;
  const monthlyLimit = sanitizeSingleLine(usage.onDemandMonthlyLimit);
  const weeklyLimit = sanitizeSingleLine(usage.weeklyLimit);
  const stale = Boolean(resetAt && resetAt.ms <= nowMs);
  const detail = [
    stale && `Last reported: ${clampPercent(usage.weeklyUsagePercent)}% used`,
    sanitizeSingleLine(usage.usagePeriod),
    weeklyLimit && `Weekly limit: ${weeklyLimit}`,
    monthlyLimit && `On-demand monthly limit: ${monthlyLimit}`,
  ];
  for (const [key, label] of TOKEN_LABELS) {
    const count = usage.tokens?.[key];
    if (Number.isSafeInteger(count) && count >= 0) {
      detail.push(`${label}: ${count.toLocaleString()}`);
    }
  }

  return makeWindow({
    id: 'weekly',
    label: 'Weekly usage',
    usedPercent: usage.weeklyUsagePercent,
    resetText,
    resetAt: resetAt?.iso,
    stale,
    detail: detail.filter(Boolean).join(' · '),
  });
}

async function readPrimaryLimits(options) {
  const opts = normalizeOptions(options);
  const base = { provider: PROVIDER, label: LABEL, fetchedAt: opts.fetchedAt };
  const useCache = !options?.execFile;

  let stdout;
  try {
    ({ stdout } = await readUsage(opts, options?.grokBotInteractive === true));
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (useCache) lastGood = null;
      return makeSnapshot({ ...base, status: 'unavailable', error: 'Grok Bot bridge not found' });
    }
    const error = conciseError(err, 'Open Grok Bot and check Settings → Usage & billing');
    if (useCache && lastGood) {
      const { plan, fetchedAt, windows } = lastGood;
      return makeSnapshot({
        ...base,
        status: 'unavailable',
        plan,
        sourceAgeSec: Math.max(0, (opts.nowMs - Date.parse(fetchedAt)) / 1000),
        windows: windows.map((win) => ({
          ...win,
          stale: true,
          usedPercent: 0,
          resetText: null,
          resetAt: null,
          detail: win.stale
            ? win.detail
            : [`Last reported: ${win.usedPercent}% used`, win.detail].filter(Boolean).join(' · '),
        })),
        error,
      });
    }
    return makeSnapshot({ ...base, status: 'unavailable', error });
  }

  let usage;
  try {
    usage = JSON.parse(stdout);
  } catch {
    return makeSnapshot({ ...base, status: 'error', error: 'Invalid JSON from Grok Bot bridge' });
  }

  const plan = sanitizeSingleLine(usage?.plan);
  const percent = usage?.weeklyUsagePercent;
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    return makeSnapshot({
      ...base,
      status: plan && percent == null ? 'unavailable' : 'error',
      plan,
      error: 'Grok Bot did not report a valid weekly usage percentage',
    });
  }

  const snapshot = makeSnapshot({
    ...base,
    status: 'ok',
    plan,
    windows: [makeUsageWindow(usage, opts.nowMs)],
  });
  if (useCache) lastGood = snapshot;
  return snapshot;
}

async function readDesktopFallback(opts) {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return null;
  const codexHome = process.env.CODEX_HOME || path.join(opts.homeDir, '.codex');
  const script = path.resolve(codexHome, 'skills', 'agent-team', 'scripts', 'Read-GrokBuildVisibleUsage.ps1');
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    await fs.access(script);
    const { stdout } = await runExecFile(opts.execFile, powershell,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
      { cwd: opts.tmpDir, timeout: Math.min(opts.timeoutMs, 4000) });
    const data = JSON.parse(stdout);
    const percent = data?.usedPercent;
    if (data?.installed !== true || data.visible !== true || data.error
        || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
    return {
      plan: sanitizeSingleLine(data.plan) || null,
      usedPercent: clampPercent(percent),
      resetText: sanitizeSingleLine(data.resetText) || null,
    };
  } catch {
    return null;
  }
}

async function getLimits(options) {
  const primary = await readPrimaryLimits(options);
  if (primary.status === 'ok' && primary.windows.some((win) => !win.stale)) return primary;
  const fallback = await readDesktopFallback(normalizeOptions(options));
  return fallback ? { ...primary, grokBuildFallback: fallback } : primary;
}

module.exports = { getLimits };
