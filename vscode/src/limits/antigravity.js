'use strict';

const path = require('node:path');
const {
  normalizeOptions,
  slugifyId,
  conciseError,
  parseResetTimestamp,
  makeWindow,
  makeSnapshot,
  runExecFile,
  uniqueWindowId,
} = require('./shared');

const PROVIDER = 'antigravity';
const LABEL = 'Antigravity';

function bucketOrder(bucket) {
  const key = [bucket.window, bucket.id, bucket.label]
    .filter((v) => typeof v === 'string')
    .join(' ')
    .toLowerCase();
  if (key.includes('5h') || key.includes('5-hour') || key.includes('5 hour')) {
    return 0;
  }
  if (key.includes('week')) {
    return 1;
  }
  return 2;
}

async function getLimits(options) {
  const opts = normalizeOptions(options);
  const legacyInstall = path.join(opts.homeDir, '.gemini', 'bin', 'agy.exe');
  const localAppData = process.env.LOCALAPPDATA || path.join(opts.homeDir, 'AppData', 'Local');
  const windowsInstall = path.join(localAppData, 'agy', 'bin', 'agy.exe');
  const args = ['usage', '--json'];
  const execOptions = { cwd: opts.tmpDir, timeout: opts.timeoutMs };

  let stdout;
  try {
    const res = await runExecFile(opts.execFile, legacyInstall, args, execOptions)
      .catch((err) => {
        if (err?.code !== 'ENOENT') throw err;
        return runExecFile(opts.execFile, windowsInstall, args, execOptions);
      });
    stdout = res.stdout;
  } catch (err) {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: err && err.code === 'ENOENT' ? 'unavailable' : 'error',
      fetchedAt: opts.fetchedAt,
      error:
        err && err.code === 'ENOENT'
          ? 'Antigravity CLI not found'
          : conciseError(err, 'Antigravity CLI failed'),
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'error',
      fetchedAt: opts.fetchedAt,
      error: 'Invalid JSON from Antigravity CLI',
    });
  }

  const cmdData = parsed && parsed.command && parsed.command.data;
  const groups = cmdData && cmdData.groups;
  if (!Array.isArray(groups)) {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'error',
      fetchedAt: opts.fetchedAt,
      error: 'Unexpected Antigravity usage payload',
    });
  }

  const windows = [];
  const usedIds = new Set();

  for (const group of groups) {
    if (!group || !Array.isArray(group.buckets)) {
      continue;
    }
    const groupLabel =
      (typeof group.label === 'string' && group.label) ||
      (typeof group.name === 'string' && group.name) ||
      (typeof group.id === 'string' && group.id) ||
      '';
    const groupKey =
      (typeof group.id === 'string' && group.id) ||
      (typeof group.name === 'string' && group.name) ||
      groupLabel;

    const buckets = group.buckets
      .filter((bucket) => bucket && typeof bucket === 'object')
      .sort((a, b) => bucketOrder(a) - bucketOrder(b));

    for (const bucket of buckets) {
      if (
        typeof bucket.remaining_fraction !== 'number' ||
        !Number.isFinite(bucket.remaining_fraction)
      ) {
        continue;
      }
      const remaining = bucket.remaining_fraction;
      const reset = parseResetTimestamp(bucket.reset_time, 'auto');
      const stale = Boolean(reset && reset.ms <= opts.nowMs);
      const usedPercent = stale ? 0 : (1 - remaining) * 100;

      const bucketWindow =
        (typeof bucket.window === 'string' && bucket.window) ||
        (typeof bucket.label === 'string' && bucket.label) ||
        (typeof bucket.id === 'string' && bucket.id) ||
        '';
      const bucketKey =
        (typeof bucket.id === 'string' && bucket.id) ||
        bucketWindow;

      const id = uniqueWindowId(
        slugifyId([groupKey, bucketKey].filter(Boolean).join('-'), 'bucket'),
        usedIds
      );
      const label = [groupLabel, bucketWindow].filter(Boolean).join(' ') || id;

      windows.push(
        makeWindow({
          id,
          label,
          usedPercent,
          resetText: reset ? reset.iso : null,
          resetAt: reset ? reset.iso : null,
          stale,
          detail: null,
        })
      );
    }
  }

  const plan = typeof cmdData.plan === 'string' && cmdData.plan ? cmdData.plan : null;

  return makeSnapshot({
    provider: PROVIDER,
    label: LABEL,
    status: 'ok',
    plan,
    fetchedAt: opts.fetchedAt,
    sourceAgeSec: null,
    windows,
    error: null,
  });
}

module.exports = { getLimits };
