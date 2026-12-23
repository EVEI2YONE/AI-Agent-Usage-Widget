'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCHEMA_VERSION = 1;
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

  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt,
    refreshIntervalMinutes,
    limitsUpdatedAt,
    tokensUpdatedAt,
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
  buildSnapshot,
  writeSnapshot,
};
