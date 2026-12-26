'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const DEFAULT_EXEC_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BUFFER = 2 * 1024 * 1024;
const MAX_ERROR_LENGTH = 200;

function resolveNowMs(now) {
  if (typeof now === 'number' && Number.isFinite(now)) {
    return now;
  }
  if (now instanceof Date && Number.isFinite(now.getTime())) {
    return now.getTime();
  }
  if (typeof now === 'string') {
    const parsed = Date.parse(now);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return Date.now();
}

function normalizeOptions(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const nowMs = resolveNowMs(opts.now);
  return {
    homeDir: typeof opts.homeDir === 'string' && opts.homeDir ? opts.homeDir : os.homedir(),
    tmpDir: typeof opts.tmpDir === 'string' && opts.tmpDir ? opts.tmpDir : os.tmpdir(),
    nowMs,
    fetchedAt: new Date(nowMs).toISOString(),
    execFile: typeof opts.execFile === 'function' ? opts.execFile : childProcess.execFile,
    timeoutMs:
      typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : DEFAULT_EXEC_TIMEOUT_MS,
  };
}

function clampPercent(value) {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) {
    return 0;
  }
  const clamped = Math.min(100, Math.max(0, num));
  return Math.round(clamped * 100) / 100;
}

function slugifyId(text, fallback = 'window') {
  if (typeof text !== 'string') {
    return fallback;
  }
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || fallback;
}

function sanitizeSingleLine(value, maxLen = MAX_ERROR_LENGTH) {
  if (typeof value !== 'string') {
    return '';
  }
  const firstLine = value
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (firstLine.length <= maxLen) {
    return firstLine;
  }
  return `${firstLine.slice(0, maxLen - 3)}...`;
}

function conciseError(err, fallback = 'Provider error') {
  if (!err || typeof err !== 'object') {
    return fallback;
  }
  if (err.code === 'ENOENT') {
    return 'Executable not found';
  }
  if (err.killed || err.code === 'ETIMEDOUT') {
    return 'Command timed out';
  }
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return 'Permission denied';
  }
  return fallback;
}

function parseResetTimestamp(value, unit = 'auto') {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  let ms = NaN;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      return null;
    }
    if (unit === 'seconds') {
      ms = value * 1000;
    } else if (unit === 'ms') {
      ms = value;
    } else {
      ms = value < 1e12 ? value * 1000 : value;
    }
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    ms = Date.parse(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(ms)) {
    return null;
  }
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() <= 1970) {
    return null;
  }
  return { ms, iso: date.toISOString() };
}

function makeWindow({
  id,
  label,
  usedPercent,
  resetText = null,
  resetAt = null,
  stale = false,
  detail = null,
}) {
  const isStale = Boolean(stale);
  return {
    id: String(id || 'window'),
    label: String(label || id || 'Window'),
    usedPercent: isStale ? 0 : clampPercent(usedPercent),
    resetText: typeof resetText === 'string' && resetText ? resetText : null,
    resetAt: typeof resetAt === 'string' && resetAt ? resetAt : null,
    stale: isStale,
    detail: typeof detail === 'string' && detail ? detail : null,
  };
}

function makeSnapshot({
  provider,
  label,
  status,
  plan = null,
  fetchedAt,
  sourceAgeSec = null,
  windows = [],
  error = null,
}) {
  return {
    provider,
    label,
    status,
    plan: typeof plan === 'string' && plan ? plan : null,
    fetchedAt,
    sourceAgeSec:
      typeof sourceAgeSec === 'number' && Number.isFinite(sourceAgeSec) ? sourceAgeSec : null,
    windows: Array.isArray(windows) ? windows : [],
    error: status === 'ok' ? null : error ? sanitizeSingleLine(String(error)) : 'Unknown error',
  };
}

function runExecFile(execFileFn, file, args, options = {}) {
  return new Promise((resolve, reject) => {
    const execOpts = {
      timeout:
        typeof options.timeout === 'number' && options.timeout > 0
          ? options.timeout
          : DEFAULT_EXEC_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: DEFAULT_MAX_BUFFER,
      encoding: 'utf8',
    };
    if (options.cwd) {
      execOpts.cwd = options.cwd;
    }
    try {
      execFileFn(file, args, execOpts, (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({
          stdout: typeof stdout === 'string' ? stdout : String(stdout || ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr || ''),
        });
      });
    } catch (syncErr) {
      reject(syncErr);
    }
  });
}

async function findFilesRecursive(rootDir, fileNameMatcher) {
  const results = [];
  let rootStat;
  try {
    rootStat = await fs.promises.lstat(rootDir);
  } catch {
    return results;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return results;
  }

  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(current);
    } catch {
      continue;
    }
    for (const name of entries) {
      const fullPath = path.join(current, name);
      let stat;
      try {
        stat = await fs.promises.lstat(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        stack.push(fullPath);
      } else if (stat.isFile() && fileNameMatcher(name)) {
        results.push({ path: fullPath, mtimeMs: stat.mtimeMs });
      }
    }
  }
  return results;
}

async function readLastMatchingLine(filePath, matcher) {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let lastMatch = null;
  try {
    for await (const line of rl) {
      if (!line) {
        continue;
      }
      const matched = matcher(line);
      if (matched !== null && matched !== undefined) {
        lastMatch = matched;
      }
    }
    return lastMatch;
  } finally {
    rl.close();
    stream.destroy();
  }
}

function uniqueWindowId(baseId, usedIds) {
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  let counter = 2;
  while (usedIds.has(`${baseId}-${counter}`)) {
    counter += 1;
  }
  const unique = `${baseId}-${counter}`;
  usedIds.add(unique);
  return unique;
}

module.exports = {
  DEFAULT_EXEC_TIMEOUT_MS,
  normalizeOptions,
  clampPercent,
  slugifyId,
  sanitizeSingleLine,
  conciseError,
  parseResetTimestamp,
  makeWindow,
  makeSnapshot,
  runExecFile,
  findFilesRecursive,
  readLastMatchingLine,
  uniqueWindowId,
};
