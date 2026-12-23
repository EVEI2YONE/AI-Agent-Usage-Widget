'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  normalizeOptions,
  slugifyId,
  conciseError,
  makeWindow,
  makeSnapshot,
  runExecFile,
  uniqueWindowId,
} = require('./shared');

const PROVIDER = 'claude';
const LABEL = 'Claude Code';
const EXT_PREFIX = 'anthropic.claude-code-';
const USAGE_LINE_RE = /^Current\s+([^:\r\n]+):\s*(\d+(?:\.\d+)?)%\s+used\b(.*?)\bresets\s+(.+?)\s*$/i;
const USAGE_LINE_NO_RESET_RE = /^Current\s+(session):\s*(\d+(?:\.\d+)?)%\s+used\b(.*)$/i;
const VERSION_RE = /^anthropic\.claude-code-(\d+(?:\.\d+)*)/i;

function parseVersionParts(dirName) {
  const match = VERSION_RE.exec(dirName);
  if (!match) {
    return null;
  }
  return match[1].split('.').map((part) => Number.parseInt(part, 10));
}

function compareCandidates(a, b) {
  if (a.version && b.version) {
    const len = Math.max(a.version.length, b.version.length);
    for (let i = 0; i < len; i += 1) {
      const av = a.version[i] || 0;
      const bv = b.version[i] || 0;
      if (av !== bv) {
        return bv - av;
      }
    }
  }
  return b.mtimeMs - a.mtimeMs;
}

async function findClaudeBinary(homeDir) {
  const extensionsDir = path.join(homeDir, '.vscode', 'extensions');
  let rootStat;
  try {
    rootStat = await fs.promises.lstat(extensionsDir);
  } catch {
    return null;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return null;
  }

  let entries;
  try {
    entries = await fs.promises.readdir(extensionsDir);
  } catch {
    return null;
  }

  const candidates = [];
  for (const name of entries) {
    if (!name.startsWith(EXT_PREFIX)) {
      continue;
    }
    const extDir = path.join(extensionsDir, name);
    let extStat;
    try {
      extStat = await fs.promises.lstat(extDir);
    } catch {
      continue;
    }
    if (extStat.isSymbolicLink() || !extStat.isDirectory()) {
      continue;
    }
    const binaryPath = path.join(
      extDir,
      'resources',
      'native-binary',
      'claude.exe'
    );
    try {
      const stat = await fs.promises.lstat(binaryPath);
      if (!stat.isSymbolicLink() && stat.isFile()) {
        candidates.push({
          path: binaryPath,
          mtimeMs: stat.mtimeMs,
          version: parseVersionParts(name),
        });
      }
    } catch {
      // Skip extension directories without a native binary.
    }
  }

  if (candidates.length === 0) {
    return null;
  }
  candidates.sort(compareCandidates);
  return candidates[0].path;
}

function countChar(str, ch) {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === ch) {
      count += 1;
    }
  }
  return count;
}

function cleanDetail(rawMiddle) {
  let text = rawMiddle.trim();
  text = text.replace(/^[\s·•|,\-;–—:]+/, '').replace(/[\s·•|,\-;–—:]+$/, '').trim();
  if (text.startsWith('(')) {
    const opens = countChar(text, '(');
    const closes = countChar(text, ')');
    if (opens > closes) {
      text = text.slice(1).trim();
    } else if (text.endsWith(')') && opens === closes) {
      text = text.slice(1, -1).trim();
    }
  }
  text = text.replace(/^[\s·•|,\-;–—:]+/, '').replace(/[\s·•|,\-;–—:]+$/, '').trim();
  return text || null;
}

function cleanResetText(rawReset, rawMiddle) {
  let text = rawReset.trim();
  const midOpens = countChar(rawMiddle, '(');
  const midCloses = countChar(rawMiddle, ')');
  const rstOpens = countChar(text, '(');
  const rstCloses = countChar(text, ')');
  if (midOpens > midCloses && rstCloses > rstOpens && text.endsWith(')')) {
    text = text.slice(0, -1).trim();
  }
  return text || null;
}

function parseUsageOutput(resultText) {
  const windows = [];
  const usedIds = new Set();
  const lines = resultText.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    const match = USAGE_LINE_RE.exec(trimmed) || USAGE_LINE_NO_RESET_RE.exec(trimmed);
    if (!match) {
      continue;
    }
    const rawName = match[1].trim();
    const percent = Number.parseFloat(match[2]);
    const rawMiddle = match[3] || '';
    const rawReset = match[4] || '';

    const baseSlug = slugifyId(rawName, 'window');
    const id = uniqueWindowId(baseSlug === 'week' ? 'weekly' : baseSlug, usedIds);
    let label = rawName.charAt(0).toUpperCase() + rawName.slice(1);
    if (baseSlug === 'session') {
      label = '5-hour (session)';
    } else if (baseSlug === 'week-all-models') {
      label = 'Weekly (all models)';
    }
    const detail = cleanDetail(rawMiddle);
    const resetText = cleanResetText(rawReset, rawMiddle);

    windows.push(
      makeWindow({
        id,
        label,
        usedPercent: percent,
        resetText,
        resetAt: null,
        stale: false,
        detail,
      })
    );
  }

  return windows;
}

async function getLimits(options) {
  const opts = normalizeOptions(options);
  const binaryPath = await findClaudeBinary(opts.homeDir);
  if (!binaryPath) {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'unavailable',
      fetchedAt: opts.fetchedAt,
      error: 'Claude Code CLI not found',
    });
  }

  let stdout;
  try {
    const res = await runExecFile(
      opts.execFile,
      binaryPath,
      ['-p', '/usage', '--output-format', 'json', '--no-session-persistence'],
      { cwd: opts.tmpDir, timeout: opts.timeoutMs }
    );
    stdout = res.stdout;
  } catch (err) {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: err && err.code === 'ENOENT' ? 'unavailable' : 'error',
      fetchedAt: opts.fetchedAt,
      error:
        err && err.code === 'ENOENT'
          ? 'Claude Code CLI not found'
          : conciseError(err, 'Claude Code CLI failed'),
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
      error: 'Invalid JSON from Claude Code CLI',
    });
  }

  if (!parsed || typeof parsed.result !== 'string') {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'error',
      fetchedAt: opts.fetchedAt,
      error: 'Unexpected Claude Code usage payload',
    });
  }

  const windows = parseUsageOutput(parsed.result);
  if (windows.length === 0) {
    return makeSnapshot({
      provider: PROVIDER,
      label: LABEL,
      status: 'error',
      fetchedAt: opts.fetchedAt,
      error: 'No usage lines found in Claude Code output',
    });
  }

  return makeSnapshot({
    provider: PROVIDER,
    label: LABEL,
    status: 'ok',
    plan: null,
    fetchedAt: opts.fetchedAt,
    sourceAgeSec: null,
    windows,
    error: null,
  });
}

module.exports = { getLimits, parseUsageOutput };
