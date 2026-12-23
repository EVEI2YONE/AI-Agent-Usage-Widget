'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

async function collectUpdateFiles(sessionsDir, cutoffMs, scanState) {
  const results = [];
  let level1;
  try {
    level1 = await fs.promises.readdir(sessionsDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return results;
    }
    scanState.readErrors += 1;
    return results;
  }

  for (const name1 of level1) {
    const dir1 = path.join(sessionsDir, name1);
    let stat1;
    try {
      stat1 = await fs.promises.lstat(dir1);
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
        scanState.readErrors += 1;
      }
      continue;
    }
    if (stat1.isSymbolicLink() || !stat1.isDirectory()) {
      continue;
    }

    let level2;
    try {
      level2 = await fs.promises.readdir(dir1);
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
        scanState.readErrors += 1;
      }
      continue;
    }

    for (const name2 of level2) {
      const dir2 = path.join(dir1, name2);
      let stat2;
      try {
        stat2 = await fs.promises.lstat(dir2);
      } catch (err) {
        if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
          scanState.readErrors += 1;
        }
        continue;
      }
      if (stat2.isSymbolicLink() || !stat2.isDirectory()) {
        continue;
      }

      const filePath = path.join(dir2, 'updates.jsonl');
      let stat;
      try {
        stat = await fs.promises.lstat(filePath);
      } catch (err) {
        if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
          scanState.readErrors += 1;
        }
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        continue;
      }
      if (stat.mtimeMs >= cutoffMs) {
        results.push({ filePath, mtimeMs: stat.mtimeMs });
      }
    }
  }

  return results;
}

function extractTurnCompleted(row) {
  if (!row || typeof row !== 'object') {
    return null;
  }
  if (row.type === 'turn_completed') {
    return row.payload && typeof row.payload === 'object' ? row.payload : row;
  }
  if (row.event === 'turn_completed') {
    if (row.data && typeof row.data === 'object') return row.data;
    if (row.payload && typeof row.payload === 'object') return row.payload;
    return row;
  }
  if (row.payload && typeof row.payload === 'object' && row.payload.type === 'turn_completed') {
    return row.payload;
  }
  return null;
}

function isValidCount(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0;
  }
  return false;
}

function hasValidTokenCounts(obj) {
  if (!obj || typeof obj !== 'object') {
    return false;
  }
  return (
    isValidCount(obj.inputTokens) ||
    isValidCount(obj.outputTokens) ||
    isValidCount(obj.cachedReadTokens) ||
    isValidCount(obj.cacheWriteTokens) ||
    isValidCount(obj.reasoningTokens)
  );
}

function hasUsableModelCounts(obj) {
  if (!obj || typeof obj !== 'object') {
    return false;
  }
  return isValidCount(obj.inputTokens) || isValidCount(obj.outputTokens);
}

function buildRecordsFromEvent(event, row, mtimeMs) {
  const timestampMs =
    parseTimestampMs(event.timestamp) ??
    parseTimestampMs(row.timestamp) ??
    parseTimestampMs(event.ts) ??
    parseTimestampMs(row.ts) ??
    mtimeMs;

  const modelUsage = event.modelUsage;
  const out = [];
  const metadataModels = new Set();

  if (Array.isArray(modelUsage) && modelUsage.length > 0) {
    for (const item of modelUsage) {
      if (typeof item === 'string' && item.trim()) {
        metadataModels.add(item.trim());
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const trimmedModel =
        typeof item.model === 'string' && item.model.trim() ? item.model.trim() : null;
      if (trimmedModel) {
        metadataModels.add(trimmedModel);
      }
      if (!hasUsableModelCounts(item)) continue;
      out.push({
        timestampMs,
        model: trimmedModel || 'unknown',
        inputTokens: toCount(item.inputTokens),
        cacheReadTokens: toCount(item.cachedReadTokens),
        cacheWriteTokens: toCount(item.cacheWriteTokens),
        outputTokens: toCount(item.outputTokens),
      });
    }
    if (out.length > 0) {
      return out;
    }
  } else if (modelUsage && typeof modelUsage === 'object') {
    for (const [modelName, usage] of Object.entries(modelUsage)) {
      const trimmedModel = modelName && modelName.trim() ? modelName.trim() : null;
      if (trimmedModel) {
        metadataModels.add(trimmedModel);
      }
      if (!hasUsableModelCounts(usage)) continue;
      out.push({
        timestampMs,
        model: trimmedModel || 'unknown',
        inputTokens: toCount(usage.inputTokens),
        cacheReadTokens: toCount(usage.cachedReadTokens),
        cacheWriteTokens: toCount(usage.cacheWriteTokens),
        outputTokens: toCount(usage.outputTokens),
      });
    }
    if (out.length > 0) {
      return out;
    }
  }

  if (hasValidTokenCounts(event)) {
    const model =
      typeof event.model === 'string' && event.model.trim()
        ? event.model.trim()
        : typeof row.model === 'string' && row.model.trim()
          ? row.model.trim()
          : metadataModels.size === 1
            ? metadataModels.values().next().value
            : 'unknown';
    out.push({
      timestampMs,
      model,
      inputTokens: toCount(event.inputTokens),
      cacheReadTokens: toCount(event.cachedReadTokens),
      cacheWriteTokens: toCount(event.cacheWriteTokens),
      outputTokens: toCount(event.outputTokens),
    });
  }

  return out;
}

async function streamFile(filePath, mtimeMs, records) {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      if (!line || !line.includes('turn_completed')) {
        continue;
      }
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      const event = extractTurnCompleted(row);
      if (!event) {
        continue;
      }
      const eventRecords = buildRecordsFromEvent(event, row, mtimeMs);
      for (const rec of eventRecords) {
        records.push(rec);
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

/**
 * Best-effort reader for Grok turn_completed token usage (unverified schema).
 * Tolerates missing directories, empty sessions, or absent token entries.
 */
async function readTokens({ homeDir, cutoffMs }) {
  const sessionsDir = path.join(homeDir, '.grok', 'sessions');

  let rootStat;
  try {
    rootStat = await fs.promises.lstat(sessionsDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return {
        status: 'unavailable',
        note: 'No Grok session logs found',
        error: null,
        records: [],
      };
    }
    return {
      status: 'error',
      note: null,
      error: 'Failed to access Grok session logs',
      records: [],
    };
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      status: 'unavailable',
      note: 'No Grok session logs found',
      error: null,
      records: [],
    };
  }

  try {
    const scanState = { readErrors: 0, readableFiles: 0 };
    const files = await collectUpdateFiles(sessionsDir, cutoffMs, scanState);
    const records = [];

    for (const file of files) {
      try {
        await streamFile(file.filePath, file.mtimeMs, records);
        scanState.readableFiles += 1;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          scanState.readErrors += 1;
        }
      }
    }

    if (scanState.readErrors > 0 && (scanState.readableFiles === 0 || records.length === 0)) {
      return {
        status: 'error',
        note: null,
        error: 'Failed to read Grok session logs',
        records: [],
      };
    }

    if (records.length === 0) {
      return {
        status: 'unavailable',
        note: 'No Grok token usage entries found',
        error: null,
        records: [],
      };
    }

    return {
      status: 'ok',
      note:
        scanState.readErrors > 0 ? 'Incomplete scan: some Grok log files could not be read' : null,
      error: null,
      records,
    };
  } catch {
    return {
      status: 'error',
      note: null,
      error: 'Failed to scan Grok session logs',
      records: [],
    };
  }
}

module.exports = { readTokens };
