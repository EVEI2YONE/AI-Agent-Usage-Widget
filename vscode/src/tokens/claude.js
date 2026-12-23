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

async function collectJsonlFiles(dir, cutoffMs, results, scanState) {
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
      await collectJsonlFiles(fullPath, cutoffMs, results, scanState);
    } else if (stat.isFile() && name.endsWith('.jsonl') && stat.mtimeMs >= cutoffMs) {
      results.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
    }
  }
}

async function streamFile(filePath, mtimeMs, deduped, unkeyed) {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      if (!line || !line.includes('"assistant"')) {
        continue;
      }
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || row.type !== 'assistant') {
        continue;
      }
      const message = row.message;
      if (!message || typeof message !== 'object') {
        continue;
      }
      const usage = message.usage;
      if (!usage || typeof usage !== 'object') {
        continue;
      }

      const timestampMs = parseTimestampMs(row.timestamp) ?? mtimeMs;
      const model =
        typeof message.model === 'string' && message.model.trim()
          ? message.model.trim()
          : 'unknown';

      const record = {
        timestampMs,
        model,
        inputTokens: toCount(usage.input_tokens),
        cacheReadTokens: toCount(usage.cache_read_input_tokens),
        cacheWriteTokens: toCount(usage.cache_creation_input_tokens),
        outputTokens: toCount(usage.output_tokens),
      };

      const messageId = typeof message.id === 'string' && message.id ? message.id : null;
      if (messageId) {
        const existing = deduped.get(messageId);
        if (!existing || record.timestampMs >= existing.timestampMs) {
          deduped.set(messageId, record);
        }
      } else {
        unkeyed.push(record);
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

/**
 * Stream Claude Code JSONL project logs and deduplicate by message.id.
 * Never retains prompt or message text.
 */
async function readTokens({ homeDir, cutoffMs }) {
  const projectsDir = path.join(homeDir, '.claude', 'projects');

  let rootStat;
  try {
    rootStat = await fs.promises.lstat(projectsDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return {
        status: 'unavailable',
        note: 'No Claude project logs found',
        error: null,
        records: [],
      };
    }
    return {
      status: 'error',
      note: null,
      error: 'Failed to access Claude project logs',
      records: [],
    };
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      status: 'unavailable',
      note: 'No Claude project logs found',
      error: null,
      records: [],
    };
  }

  try {
    const files = [];
    const scanState = { readErrors: 0, readableFiles: 0 };
    await collectJsonlFiles(projectsDir, cutoffMs, files, scanState);
    // Process oldest to newest so last seen wins when timestamps match.
    files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.filePath.localeCompare(b.filePath));

    const deduped = new Map();
    const unkeyed = [];

    for (const file of files) {
      try {
        await streamFile(file.filePath, file.mtimeMs, deduped, unkeyed);
        scanState.readableFiles += 1;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          scanState.readErrors += 1;
        }
      }
    }

    const records = [...deduped.values(), ...unkeyed];
    if (scanState.readErrors > 0 && (scanState.readableFiles === 0 || records.length === 0)) {
      return {
        status: 'error',
        note: null,
        error: 'Failed to read Claude project logs',
        records: [],
      };
    }

    return {
      status: 'ok',
      note:
        scanState.readErrors > 0 ? 'Incomplete scan: some Claude log files could not be read' : null,
      error: null,
      records,
    };
  } catch {
    return {
      status: 'error',
      note: null,
      error: 'Failed to scan Claude project logs',
      records: [],
    };
  }
}

module.exports = { readTokens };
