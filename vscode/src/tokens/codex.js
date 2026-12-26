'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const ROLLOUT_PATTERN = /^rollout-.*\.jsonl$/;

function parseOptionalCount(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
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

function extractModel(row) {
  const candidates = [
    row && row.payload && row.payload.model,
    row && row.payload && row.payload.info && row.payload.info.model,
    row && row.model,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return null;
}

function extractTotalUsage(row) {
  if (!row || typeof row !== 'object') {
    return null;
  }
  const candidates = [
    row.payload && row.payload.info && row.payload.info.total_token_usage,
    row.payload && row.payload.total_token_usage,
    row.info && row.info.total_token_usage,
    row.total_token_usage,
  ];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function collectRolloutFiles(dir, cutoffMs, results, scanState) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return;
    }
    scanState.readErrors += 1;
    return;
  }

  for (const name of entries) {
    const fullPath = path.join(dir, name);
    let stat;
    try {
      stat = await fs.promises.lstat(fullPath);
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
        scanState.readErrors += 1;
      }
      continue;
    }
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      await collectRolloutFiles(fullPath, cutoffMs, results, scanState);
    } else if (stat.isFile() && ROLLOUT_PATTERN.test(name) && stat.mtimeMs >= cutoffMs) {
      results.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
    }
  }
}

async function readSessionFile(filePath, mtimeMs, cutoffMs) {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let activeModel = null;
  let prev = null;
  const records = [];

  try {
    for await (const line of rl) {
      if (!line || (!line.includes('total_token_usage') && !line.includes('"model"'))) {
        continue;
      }
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || typeof row !== 'object') {
        continue;
      }

      const model = extractModel(row);
      if (model) {
        activeModel = model;
      }

      const usage = extractTotalUsage(row);
      if (!usage) {
        continue;
      }

      const parsedRawInput = parseOptionalCount(usage.input_tokens);
      const parsedCacheRead = parseOptionalCount(usage.cached_input_tokens);
      const parsedCacheWrite = parseOptionalCount(usage.cache_write_input_tokens);
      const parsedOutput = parseOptionalCount(usage.output_tokens);

      const curr = {
        rawInput: parsedRawInput ?? (prev ? prev.rawInput : 0),
        cacheRead: parsedCacheRead ?? (prev ? prev.cacheRead : 0),
        cacheWrite: parsedCacheWrite ?? (prev ? prev.cacheWrite : 0),
        output: parsedOutput ?? (prev ? prev.output : 0),
      };
      const isReset =
        prev !== null &&
        ((parsedRawInput !== null && parsedRawInput < prev.rawInput) ||
          (parsedCacheRead !== null && parsedCacheRead < prev.cacheRead) ||
          (parsedCacheWrite !== null && parsedCacheWrite < prev.cacheWrite) ||
          (parsedOutput !== null && parsedOutput < prev.output));

      let deltaRawInput;
      let deltaCacheRead;
      let deltaCacheWrite;
      let deltaOutput;
      if (prev === null || isReset) {
        deltaRawInput = parsedRawInput ?? 0;
        deltaCacheRead = parsedCacheRead ?? 0;
        deltaCacheWrite = parsedCacheWrite ?? 0;
        deltaOutput = parsedOutput ?? 0;
        prev = {
          rawInput: deltaRawInput,
          cacheRead: deltaCacheRead,
          cacheWrite: deltaCacheWrite,
          output: deltaOutput,
        };
      } else {
        deltaRawInput = curr.rawInput - prev.rawInput;
        deltaCacheRead = curr.cacheRead - prev.cacheRead;
        deltaCacheWrite = curr.cacheWrite - prev.cacheWrite;
        deltaOutput = curr.output - prev.output;
        prev = curr;
      }

      const inputTokens = Math.max(0, deltaRawInput - deltaCacheRead - deltaCacheWrite);
      const hasDelta =
        inputTokens > 0 || deltaCacheRead > 0 || deltaCacheWrite > 0 || deltaOutput > 0;
      const timestampMs =
        parseTimestampMs(row.timestamp) ??
        parseTimestampMs(row.payload && row.payload.timestamp) ??
        mtimeMs;

      if (hasDelta && (cutoffMs === undefined || timestampMs >= cutoffMs)) {
        records.push({
          timestampMs,
          model: model || activeModel || 'unknown',
          inputTokens,
          cacheReadTokens: deltaCacheRead,
          cacheWriteTokens: deltaCacheWrite,
          outputTokens: deltaOutput,
        });
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return records;
}

/**
 * Stream OpenAI Codex rollout logs and attribute deltas between successive
 * cumulative total_token_usage snapshots to each event timestamp and active model.
 * Subtracts cached_input_tokens and cache_write_input_tokens from input_tokens.
 */
async function readTokens({ homeDir, cutoffMs }) {
  const sessionsDir = path.join(homeDir, '.codex', 'sessions');

  let rootStat;
  try {
    rootStat = await fs.promises.lstat(sessionsDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return {
        status: 'unavailable',
        note: 'No Codex session logs found',
        error: null,
        records: [],
      };
    }
    return {
      status: 'error',
      note: null,
      error: 'Failed to access Codex session logs',
      records: [],
    };
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      status: 'unavailable',
      note: 'No Codex session logs found',
      error: null,
      records: [],
    };
  }

  try {
    const files = [];
    const scanState = { readErrors: 0, readableFiles: 0 };
    await collectRolloutFiles(sessionsDir, cutoffMs, files, scanState);

    const records = [];
    for (const file of files) {
      try {
        const fileRecords = await readSessionFile(file.filePath, file.mtimeMs, cutoffMs);
        scanState.readableFiles += 1;
        for (const rec of fileRecords) {
          records.push(rec);
        }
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
        error: 'Failed to read Codex session logs',
        records: [],
      };
    }

    return {
      status: 'ok',
      note:
        scanState.readErrors > 0 ? 'Incomplete scan: some Codex log files could not be read' : null,
      error: null,
      records,
    };
  } catch {
    return {
      status: 'error',
      note: null,
      error: 'Failed to scan Codex session logs',
      records: [],
    };
  }
}

module.exports = { readTokens };
