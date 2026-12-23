'use strict';

const fs = require('node:fs');
const { getAllLimits } = require('./limits');
const { getTokenUsage } = require('./tokens');
const { getSnapshotPath, buildSnapshot, writeSnapshot } = require('./snapshot');

function parseArgs(argv) {
  let includeTokens = false;
  let full = false;
  for (const arg of argv) {
    if (arg === '--tokens') {
      includeTokens = true;
    } else if (arg === '--full') {
      full = true;
    } else {
      return { ok: false, includeTokens: false, full: false };
    }
  }
  return { ok: true, includeTokens, full };
}

async function readPreviousSnapshot(filePath, fsp) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function runCli(argv = process.argv.slice(2), deps = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const parsedArgs = parseArgs(args);

  if (!parsedArgs.ok) {
    stderr.write('Usage: cli.js [--tokens] [--full]\n');
    return 1;
  }

  const homeDir = typeof deps.homeDir === 'string' && deps.homeDir ? deps.homeDir : undefined;
  const fsp = deps.fs || fs.promises;
  const fetchLimits = typeof deps.getAllLimits === 'function' ? deps.getAllLimits : getAllLimits;
  const fetchTokens = typeof deps.getTokenUsage === 'function' ? deps.getTokenUsage : getTokenUsage;
  const persistSnapshot =
    typeof deps.writeSnapshot === 'function' ? deps.writeSnapshot : writeSnapshot;
  const nowValue = deps.now !== undefined ? deps.now : Date.now();
  const nowMs =
    typeof nowValue === 'number' && Number.isFinite(nowValue)
      ? nowValue
      : nowValue instanceof Date && Number.isFinite(nowValue.getTime())
        ? nowValue.getTime()
        : typeof nowValue === 'string' && Number.isFinite(Date.parse(nowValue))
          ? Date.parse(nowValue)
          : Date.now();
  const updatedAt = new Date(nowMs).toISOString();

  const snapshotPath = getSnapshotPath(homeDir);
  const previous = await readPreviousSnapshot(snapshotPath, fsp);

  const prevRefreshInterval =
    previous &&
    typeof previous.refreshIntervalMinutes === 'number' &&
    Number.isFinite(previous.refreshIntervalMinutes) &&
    previous.refreshIntervalMinutes > 0
      ? previous.refreshIntervalMinutes
      : null;

  const prevTokens =
    previous &&
    previous.tokens &&
    typeof previous.tokens === 'object' &&
    !Array.isArray(previous.tokens)
      ? previous.tokens
      : null;

  const prevTokensUpdatedAt =
    previous && typeof previous.tokensUpdatedAt === 'string' && previous.tokensUpdatedAt
      ? previous.tokensUpdatedAt
      : null;

  const collectOptions = { now: nowMs };
  if (homeDir) {
    collectOptions.homeDir = homeDir;
  }

  const limitsTask = Promise.resolve().then(() => fetchLimits(collectOptions));
  const tokensTask = parsedArgs.includeTokens
    ? Promise.resolve().then(() => fetchTokens(collectOptions))
    : null;

  const tasks = tokensTask ? [limitsTask, tokensTask] : [limitsTask];
  const results = await Promise.allSettled(tasks);

  let limits = [];
  if (results[0].status === 'fulfilled' && Array.isArray(results[0].value)) {
    limits = results[0].value;
  }
  const limitsUpdatedAt = updatedAt;

  let tokens = prevTokens;
  let tokensUpdatedAt = prevTokensUpdatedAt;
  if (tokensTask) {
    const tokenResult = results[1];
    if (
      tokenResult.status === 'fulfilled' &&
      tokenResult.value &&
      typeof tokenResult.value === 'object' &&
      !Array.isArray(tokenResult.value)
    ) {
      tokens = tokenResult.value;
      tokensUpdatedAt = updatedAt;
    }
  }

  const snapshotInput = {
    refreshIntervalMinutes: prevRefreshInterval,
    limitsUpdatedAt,
    tokensUpdatedAt,
    limits,
    tokens,
  };

  const writeOpts = { updatedAt, now: nowMs };
  if (homeDir) {
    writeOpts.homeDir = homeDir;
  }

  const built = buildSnapshot(snapshotInput, writeOpts);
  const writeResult = await persistSnapshot(snapshotInput, writeOpts);
  if (!writeResult || !writeResult.ok) {
    stderr.write('Failed to write usage snapshot\n');
  }

  const output = parsedArgs.full
    ? built
    : { updatedAt: built.updatedAt, agents: built.agents };

  stdout.write(JSON.stringify(output, null, 2) + '\n');

  const anySucceeded = limits.some((item) => item && item.status === 'ok');
  return anySucceeded ? 0 : 1;
}

if (require.main === module) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write('Failed to collect usage data\n');
      process.exitCode = 1;
    }
  );
}

module.exports = {
  parseArgs,
  runCli,
};
