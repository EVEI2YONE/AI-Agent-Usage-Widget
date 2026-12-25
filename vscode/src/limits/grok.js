'use strict';

const path = require('node:path');
const {
  normalizeOptions,
  conciseError,
  parseResetTimestamp,
  makeWindow,
  makeSnapshot,
  runExecFile,
} = require('./shared');

const PROVIDER = 'grok';
const LABEL = 'Grok';

function formatPartialFailure(value) {
  return value ? 'Partial failure reported' : null;
}

async function getLimits(options) {
  const opts = normalizeOptions(options);
  const exePath = path.join(opts.homeDir, '.grok', 'bin', 'grok.exe');

  let stdout;
  try {
    const res = await runExecFile(opts.execFile, exePath, ['usage', '--json'], {
      cwd: opts.tmpDir,
      timeout: opts.timeoutMs,
    });
    stdout = res.stdout;
  } catch (err) {
    // Report the known CLI limitation without displaying arbitrary process output.
    if (err?.code === 1 && err.message?.trimEnd().endsWith('Run /usage inside grok instead.')) {
      return makeSnapshot({
        provider: PROVIDER,
        label: LABEL,
        status: 'unavailable',
        fetchedAt: opts.fetchedAt,
        error: 'Plan usage is available through /usage inside Grok',
      });
    }
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'error',
      fetchedAt: opts.fetchedAt,
      error:
        err && err.code === 'ENOENT'
          ? 'Grok CLI not found'
          : conciseError(err, 'Grok CLI failed'),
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
      error: 'Invalid JSON from Grok CLI',
    });
  }

  if (!parsed || typeof parsed !== 'object') {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'error',
      fetchedAt: opts.fetchedAt,
      error: 'Unexpected Grok usage payload',
    });
  }

  const plan = typeof parsed.plan === 'string' && parsed.plan ? parsed.plan : null;
  const partialNote = formatPartialFailure(parsed.partialFailure);

  if (parsed.status !== 'ok') {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'error',
      plan,
      fetchedAt: opts.fetchedAt,
      error: partialNote
        ? 'Grok usage unavailable (partial failure)'
        : 'Grok usage unavailable',
    });
  }

  if (typeof parsed.usedPercent !== 'number' || !Number.isFinite(parsed.usedPercent)) {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'error',
      plan,
      fetchedAt: opts.fetchedAt,
      error: partialNote
        ? 'Grok usage incomplete (partial failure)'
        : 'Grok usage missing usedPercent',
    });
  }
  const rawPercent = parsed.usedPercent;

  const reset = parseResetTimestamp(parsed.resetsAt, 'auto');
  const stale = Boolean(reset && reset.ms <= opts.nowMs);

  const windows = [
    makeWindow({
      id: 'primary',
      label: 'Usage',
      usedPercent: stale ? 0 : rawPercent,
      resetText: reset ? reset.iso : null,
      resetAt: reset ? reset.iso : null,
      stale,
      detail: partialNote,
    }),
  ];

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
