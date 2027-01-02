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

const PROVIDER = 'grok';
const LABEL = 'Grok';
const TOKEN_PREFIX = 'cursor-safe-storage:v1:';
const DEFAULT_BACKEND = 'https://api2.cursor.sh';
const CLIENT_VERSION = '3.37.16';

function dataRoot(opts) {
  if (opts.homeDir && opts.homeDir !== os.homedir()) {
    return path.join(opts.homeDir, 'AppData', 'Roaming', 'Cursor');
  }
  return path.join(process.env.APPDATA || path.join(opts.homeDir, 'AppData', 'Roaming'), 'Cursor');
}

function installExe(opts) {
  const localAppData =
    opts.homeDir && opts.homeDir !== os.homedir()
      ? path.join(opts.homeDir, 'AppData', 'Local')
      : process.env.LOCALAPPDATA || path.join(opts.homeDir, 'AppData', 'Local');
  return path.join(localAppData, 'Programs', 'cursor', 'Cursor.exe');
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
  return `${bytes.toString('base64')}${machineId}`;
}

async function dpapiUnprotect(buf, opts) {
  const dir = await fs.mkdtemp(path.join(opts.tmpDir, 'grok-build-'));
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

async function decryptAccessToken(stored, root, opts) {
  if (typeof stored !== 'string' || !stored) return null;
  if (!stored.startsWith(TOKEN_PREFIX)) return stored;
  const blob = Buffer.from(stored.slice(TOKEN_PREFIX.length), 'base64');
  if (blob.subarray(0, 3).toString('utf8') !== 'v10') return null;
  const localState = JSON.parse(await fs.readFile(path.join(root, 'Local State'), 'utf8'));
  const encryptedKey = Buffer.from(String(localState?.os_crypt?.encrypted_key || ''), 'base64');
  if (encryptedKey.subarray(0, 5).toString('utf8') !== 'DPAPI') return null;
  const key = await dpapiUnprotect(encryptedKey.subarray(5), opts);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(3, 15));
  decipher.setAuthTag(blob.subarray(blob.length - 16));
  return Buffer.concat([
    decipher.update(blob.subarray(15, blob.length - 16)),
    decipher.final(),
  ]).toString('utf8');
}

function readAuthItems(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const read = (key) => {
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key);
      if (!row || row.value == null) return null;
      return Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value);
    };
    return {
      accessToken: read('cursorAuth/accessToken'),
      backendUrl: read('cursorAuth/storedServerBackendUrl') || DEFAULT_BACKEND,
    };
  } finally {
    db.close();
  }
}

async function readDesktopSession(opts) {
  const root = dataRoot(opts);
  const dbPath = path.join(root, 'User', 'globalStorage', 'state.vscdb');
  try {
    await fs.access(dbPath);
  } catch {
    try {
      await fs.access(installExe(opts));
      return { error: 'signed_out' };
    } catch {
      return { error: 'not_installed' };
    }
  }

  try {
    const items = readAuthItems(dbPath);
    const accessToken = await decryptAccessToken(items.accessToken, root, opts);
    if (!accessToken) return { error: 'signed_out' };
    let machineId = '';
    try {
      const storage = JSON.parse(
        await fs.readFile(path.join(root, 'User', 'globalStorage', 'storage.json'), 'utf8')
      );
      machineId = typeof storage['telemetry.machineId'] === 'string' ? storage['telemetry.machineId'] : '';
    } catch {
      machineId = '';
    }
    return { accessToken, backendUrl: items.backendUrl, machineId };
  } catch {
    return { error: 'signed_out' };
  }
}

async function postDashboard(session, method, timeoutMs) {
  const headers = {
    authorization: `Bearer ${session.accessToken}`,
    'content-type': 'application/json',
    'connect-protocol-version': '1',
    'x-cursor-client-version': CLIENT_VERSION,
    'x-cursor-client-type': 'ide',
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
  const reset = parseResetTimestamp(
    typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value,
    'ms'
  );
  return reset ? reset.iso : null;
}

async function readPlanUsage(opts, options) {
  const session = options.readDesktopSession
    ? await options.readDesktopSession(opts)
    : await readDesktopSession(opts);
  if (!session?.accessToken) return { error: session?.error || 'signed_out' };

  const post = options.postDashboard || postDashboard;
  const [usageRes, planRes] = await Promise.all([
    post(session, 'GetCurrentPeriodUsage', opts.timeoutMs),
    post(session, 'GetPlanInfo', opts.timeoutMs),
  ]);
  if (usageRes?.status === 401 || planRes?.status === 401) return { error: 'signed_out' };
  const used = usageRes?.json?.planUsage?.totalPercentUsed;
  if (usageRes?.status !== 200 || !Number.isFinite(Number(used))) return { error: 'request_failed' };

  const planInfo = planRes?.json?.planInfo || {};
  const period = String(planInfo.includedUsagePeriod || '');
  return {
    plan: sanitizeSingleLine(planInfo.planName) || null,
    usedPercent: clampPercent(Number(used)),
    resetAt: resetIso(planInfo.includedUsageResetsAt ?? usageRes.json.billingCycleEnd),
    windowId: /WEEKLY/i.test(period) ? 'weekly' : /MONTHLY/i.test(period) ? 'monthly' : 'primary',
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
          id: reading.windowId || 'weekly',
          label: 'Usage',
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
        ? 'Grok Build is not installed'
        : reading?.error === 'signed_out'
          ? 'Sign in to Grok Build to read usage'
          : 'Grok Build usage request failed',
  });
}

module.exports = { getLimits };
