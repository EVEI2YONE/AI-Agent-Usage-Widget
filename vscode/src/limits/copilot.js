'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {
  normalizeOptions,
  makeSnapshot,
  makeWindow,
  parseResetTimestamp,
  runExecFile,
} = require('./shared');

const LABELS = new Map([
  ['chat', 'Chat'],
  ['completions', 'Completions'],
  ['premium_interactions', 'Premium interactions'],
  ['five_hour', '5-hour'],
  ['weekly', 'Weekly'],
  ['monthly', 'Monthly'],
]);

async function nodeExecutable(homeDir) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const supported = major > 22 || (major === 22 && minor >= 12) || (major === 20 && minor >= 19);
  if (!process.versions.electron && supported) {
    return process.execPath;
  }
  if (process.platform === 'win32') {
    const bundled = path.join(homeDir, '.cache', 'codex-runtimes', 'codex-primary-runtime',
      'dependencies', 'node', 'bin', 'node.exe');
    if (await fs.access(bundled).then(() => true, () => false)) return bundled;
  }
  return 'node';
}

function quotaWindow(quota, nowMs) {
  const label = LABELS.get(quota?.sourceId) || LABELS.get(quota?.id);
  if (!label) return null;
  const remaining = quota.remainingPercent;
  const unlimited = quota.unlimited === true;
  const known = !unlimited && Number.isFinite(remaining) && remaining >= 0 && remaining <= 100;
  const reset = parseResetTimestamp(quota.resetAt);
  const win = makeWindow({
    id: quota.id,
    label,
    usedPercent: known ? 100 - remaining : 0,
    resetAt: reset?.iso,
    stale: Boolean(known && reset && reset.ms <= nowMs),
    detail: unlimited ? 'Unlimited' : known ? null : 'Usage unavailable',
  });
  if (!known || win.stale) win.usedPercent = null;
  return win;
}

async function getLimits(options) {
  const opts = normalizeOptions({ ...options, timeoutMs: options?.timeoutMs ?? 16000 });
  const base = { provider: 'copilot', label: 'GitHub Copilot', fetchedAt: opts.fetchedAt };
  const codexHome = process.env.CODEX_HOME || path.join(opts.homeDir, '.codex');
  const script = path.resolve(codexHome, 'skills', 'agent-team', 'scripts', 'copilot-usage', 'read.mjs');
  if (!await fs.access(script).then(() => true, () => false)) {
    return makeSnapshot({ ...base, status: 'unavailable', error: 'Copilot quota reader is not installed' });
  }

  let stdout;
  try {
    ({ stdout } = await runExecFile(opts.execFile, await nodeExecutable(opts.homeDir), [script], {
      cwd: opts.tmpDir,
      timeout: Math.min(opts.timeoutMs, 16000),
    }));
  } catch (error) {
    const message = error?.code === 'ENOENT' ? 'Node.js is required for the Copilot quota reader'
      : error?.killed ? 'Copilot quota reader timed out' : 'Copilot quota reader failed';
    return makeSnapshot({ ...base, status: 'unavailable', error: message });
  }

  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    return makeSnapshot({ ...base, status: 'error', error: 'Invalid JSON from Copilot quota reader' });
  }
  if (result?.agent !== 'copilot' || typeof result.available !== 'boolean' || !Array.isArray(result.windows)) {
    return makeSnapshot({ ...base, status: 'error', error: 'Unexpected Copilot quota response' });
  }
  if (!result.available) {
    const error = result.reason === 'quota_access_denied'
      ? 'Copilot quota access was denied' : 'Copilot quota unavailable in the current session';
    return makeSnapshot({ ...base, status: 'unavailable', error });
  }
  const windows = result.windows.map((quota) => quotaWindow(quota, opts.nowMs)).filter(Boolean);
  return windows.length
    ? makeSnapshot({ ...base, status: 'ok', windows })
    : makeSnapshot({ ...base, status: 'unavailable', error: 'Copilot did not report supported quotas' });
}

module.exports = { getLimits };
