'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  normalizeOptions,
  clampPercent,
  sanitizeSingleLine,
  parseResetTimestamp,
  makeWindow,
  makeSnapshot,
  runExecFile,
} = require('./shared');

const PROVIDER = 'grok-bot';
const LABEL = 'Grok Bot';
const DEFAULT_BACKEND = 'https://api2.cursor.sh';
const CLIENT_VERSION = '1.17.1';

function dataRoot(opts) {
  if (opts.homeDir && opts.homeDir !== os.homedir()) {
    return path.join(opts.homeDir, 'AppData', 'Roaming', 'Grok Bot');
  }
  return path.join(process.env.APPDATA || path.join(opts.homeDir, 'AppData', 'Roaming'), 'Grok Bot');
}

function installExe(opts) {
  const localAppData =
    opts.homeDir && opts.homeDir !== os.homedir()
      ? path.join(opts.homeDir, 'AppData', 'Local')
      : process.env.LOCALAPPDATA || path.join(opts.homeDir, 'AppData', 'Local');
  return path.join(localAppData, 'Programs', 'Grok Bot', 'Grok Bot.exe');
}

function checksum(machineId) {
  if (!machineId) return null;
  const kilo = Math.floor(Date.now() / 1e6);
  const bytes = Buffer.from([
    Math.floor(kilo / 2 ** 40) & 255,
    Math.floor(kilo / 2 ** 32) & 255,
    Math.floor(kilo / 2 ** 24) & 255,
    Math.floor(kilo / 2 ** 16) & 255,
    Math.floor(kilo / 2 ** 8) & 255,
    kilo & 255,
  ]);
  let last = 165;
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = ((bytes[i] ^ last) + (i % 256)) & 255;
    last = bytes[i];
  }
  return `${bytes.toString('base64url')}${machineId}`;
}

async function dpapiUnprotect(buf, opts) {
  const dir = await fs.mkdtemp(path.join(opts.tmpDir, 'grok-bot-'));
  const inFile = path.join(dir, 'in.bin');
  const outFile = path.join(dir, 'out.bin');
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  try {
    await fs.writeFile(inFile, buf);
    await runExecFile(
      opts.execFile,
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.Security; $in=[IO.File]::ReadAllBytes(${quote(inFile)}); $out=[Security.Cryptography.ProtectedData]::Unprotect($in,$null,'CurrentUser'); [IO.File]::WriteAllBytes(${quote(outFile)}, $out)`,
      ],
      { cwd: opts.tmpDir, timeout: Math.min(opts.timeoutMs, 8000) }
    );
    return await fs.readFile(outFile);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function ciphertext(stored) {
  if (typeof stored !== 'string' || !stored || stored.startsWith('plaintext:v1:')) return null;
  if (!stored.startsWith('scoped:v1:')) return stored;
  const rest = stored.slice('scoped:v1:'.length);
  const sep = rest.indexOf(':');
  return sep >= 0 && rest.slice(sep + 1) ? rest.slice(sep + 1) : null;
}

function opaqueMachineId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return id && id.length <= 127 && /^[0-9A-Za-z_-]+$/.test(id) ? id : '';
}

async function decryptSecret(stored, key, opts) {
  const encoded = ciphertext(stored);
  if (!encoded) return null;
  const blob = Buffer.from(encoded, 'base64');
  if (blob.subarray(0, 3).toString('utf8') !== 'v10') return encoded;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(3, 15));
  decipher.setAuthTag(blob.subarray(blob.length - 16));
  return Buffer.concat([
    decipher.update(blob.subarray(15, blob.length - 16)),
    decipher.final(),
  ]).toString('utf8');
}

async function readSafeStorageKey(root, opts) {
  const localState = JSON.parse(await fs.readFile(path.join(root, 'Local State'), 'utf8'));
  const encryptedKey = Buffer.from(String(localState?.os_crypt?.encrypted_key || ''), 'base64');
  if (encryptedKey.subarray(0, 5).toString('utf8') !== 'DPAPI') return null;
  return dpapiUnprotect(encryptedKey.subarray(5), opts);
}

async function readDesktopSession(opts) {
  const root = dataRoot(opts);
  const secretsPath = path.join(root, 'sand-secrets.json');
  try {
    await fs.access(secretsPath);
  } catch {
    try {
      await fs.access(installExe(opts));
      return { error: 'signed_out' };
    } catch {
      return { error: 'not_installed' };
    }
  }

  try {
    const secrets = JSON.parse(await fs.readFile(secretsPath, 'utf8'));
    const key = await readSafeStorageKey(root, opts);
    if (!key) return { error: 'signed_out' };
    const accountsRaw = secrets['cursor-accounts'];
    let accounts;
    try {
      accounts = JSON.parse(String(accountsRaw || ''));
    } catch {
      accounts = JSON.parse(String((await decryptSecret(accountsRaw, key, opts)) || ''));
    }
    const active = accounts && typeof accounts.active === 'string' ? accounts.active : '';
    const record = active && accounts.accounts ? accounts.accounts[active] : null;
    const accessToken = await decryptSecret(record && record['cursor-access-token'], key, opts);
    if (!accessToken) return { error: 'signed_out' };
    const machineId = opaqueMachineId(await decryptSecret(secrets['cursor-machine-id'], key, opts));
    return { accessToken, backendUrl: DEFAULT_BACKEND, machineId };
  } catch {
    return { error: 'signed_out' };
  }
}

async function postDashboard(session, method, timeoutMs) {
  const headers = {
    authorization: `Bearer ${session.accessToken}`,
    'content-type': 'application/json',
    'connect-protocol-version': '1',
    'x-cursor-client-type': 'sand',
    'x-cursor-client-version': CLIENT_VERSION,
    'x-cursor-client-app': 'grok-bot-desktop',
    'x-cursor-client-source': 'sand-desktop',
  };
  const stamp = checksum(session.machineId);
  if (stamp) headers['x-cursor-checksum'] = stamp;
  const res = await fetch(new URL(`/aiserver.v1.DashboardService/${method}`, session.backendUrl || DEFAULT_BACKEND), {
    method: 'POST',
    headers,
    body: '{}',
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function resetIso(value) {
  if (value && typeof value === 'object' && value.seconds != null) {
    value = Number(value.seconds) * 1000;
  }
  const reset = parseResetTimestamp(
    typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value,
    'ms'
  );
  return reset ? reset.iso : null;
}

function planLabel(json) {
  const cursorPlan = sanitizeSingleLine(json?.cursorPlanName);
  if (json?.isUnified && cursorPlan) return cursorPlan;
  return sanitizeSingleLine(json?.grokPlanLabel) || cursorPlan || null;
}

async function readPlanUsage(opts, options) {
  const session = options.readDesktopSession
    ? await options.readDesktopSession(opts)
    : await readDesktopSession(opts);
  if (!session?.accessToken) return { error: session?.error || 'signed_out' };

  const post = options.postDashboard || postDashboard;
  const usageRes = await post(session, 'GetSandUsageStatus', opts.timeoutMs);
  if (usageRes?.status === 401) return { error: 'signed_out' };
  const used = usageRes?.json?.usagePercent;
  if (
    usageRes?.status !== 200
    || usageRes.json?.usesPooledEnterpriseAllowance
    || !Number.isFinite(Number(used))
  ) {
    return { error: 'request_failed' };
  }

  return {
    plan: planLabel(usageRes.json),
    usedPercent: clampPercent(Number(used)),
    resetAt: resetIso(usageRes.json.nextResetTimestampUtc),
  };
}

async function getLimits(options) {
  const opts = normalizeOptions(options);
  let reading;
  try {
    reading = await readPlanUsage(opts, options || {});
  } catch {
    reading = { error: 'request_failed' };
  }
  if (reading && Number.isFinite(reading.usedPercent)) {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'ok',
      plan: reading.plan,
      fetchedAt: opts.fetchedAt,
      windows: [
        makeWindow({
          id: 'weekly',
          label: 'Weekly usage',
          usedPercent: reading.usedPercent,
          resetAt: reading.resetAt,
        }),
      ],
    });
  }
  return makeSnapshot({
    provider: PROVIDER,
    label: LABEL,
    status: 'unavailable',
    fetchedAt: opts.fetchedAt,
    error:
      reading?.error === 'not_installed'
        ? 'Grok Bot is not installed'
        : reading?.error === 'signed_out'
          ? 'Sign in to Grok Bot to read usage'
          : 'Grok Bot usage request failed',
  });
}

module.exports = { getLimits };
