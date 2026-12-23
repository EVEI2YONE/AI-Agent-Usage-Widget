'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { RATES, CACHE_MULTIPLIERS, estimateCost } = require('../src/tokens/rates');
const { getTokenUsage } = require('../src/tokens/index');

function createTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-usage-tokens-'));
}

function writeJsonl(filePath, rows, mtimeMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n';
  fs.writeFileSync(filePath, content, 'utf8');
  if (mtimeMs !== undefined) {
    const time = new Date(mtimeMs);
    fs.utimesSync(filePath, time, time);
  }
}

function assertClose(actual, expected, epsilon = 1e-12) {
  assert.equal(typeof actual, 'number');
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `Expected ${actual} to be within ${epsilon} of ${expected}`
  );
}

test('rates exports exact prices, cache multipliers, and cost calculation', () => {
  assert.deepEqual(CACHE_MULTIPLIERS, { read: 0.1, write: 1.25 });
  assert.deepEqual(RATES, {
    'claude-fable-5-2': { input: 8, output: 40 },
    'claude-opus-5-6': { input: 4, output: 20 },
    'claude-sonnet-5-6': { input: 2, output: 10 },
    'claude-haiku-5-5': { input: 0.1, output: 0.5 },
    'gpt-6.3-astra': { input: 8, output: 40 },
    'gpt-6.2-astra': { input: 8, output: 40 },
    'gpt-6-astra': { input: 10, output: 50 },
    'gpt-6.2-sol': { input: 2, output: 10 },
    'gpt-6.1-sol': { input: 2, output: 10 },
    'gpt-6-sol': { input: 2, output: 10 },
    'gpt-6.1-terra': { input: 1, output: 5 },
    'gpt-6-luna': { input: 0.1, output: 0.5 },
  });

  const sonnetCost = estimateCost('claude-sonnet-5-6', {
    inputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: 1_000_000,
    outputTokens: 500_000,
  });
  // 2 + 2*0.1 + 2*1.25 + 10*0.5 = 2 + 0.2 + 2.5 + 5 = 9.7
  assertClose(sonnetCost, 9.7);

  // Trailing date suffixes tolerated.
  assertClose(
    estimateCost('claude-sonnet-5-6-20260501', {
      inputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      outputTokens: 500_000,
    }),
    9.7
  );
  assertClose(
    estimateCost('gpt-6-astra-2026-01-15', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    }),
    60
  );

  // Placeholder / unrecognized ids stay unpriced.
  assert.equal(estimateCost('gpt-6.x-sol', { inputTokens: 1000, outputTokens: 1000 }), null);
  assert.equal(estimateCost('gpt-6.x-astra', { inputTokens: 1000, outputTokens: 1000 }), null);
  assert.equal(estimateCost('claude-sonnet-5-6-preview', { inputTokens: 1000 }), null);
  assert.equal(estimateCost('claude-sonnet-5-6-20260501-extra', { inputTokens: 1000 }), null);
  assert.equal(
    estimateCost('unknown-model-xyz', {
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1000,
    }),
    null
  );
  assert.equal(estimateCost('__proto__', { inputTokens: 1000 }), null);
  assert.equal(estimateCost('toString', { inputTokens: 1000 }), null);
});

test('claude dedupes by message.id, separates today vs last7d, and skips old files', async () => {
  const homeDir = createTempHome();
  try {
    const now = new Date(2026, 4, 10, 15, 0, 0).getTime(); // local 2026-05-10 15:00
    const todayTs = new Date(2026, 4, 10, 10, 30, 0).toISOString();
    const threeDaysAgoTs = new Date(2026, 4, 7, 12, 0, 0).toISOString();
    const tenDaysAgoMs = now - 10 * 86400000;

    const recentFile = path.join(homeDir, '.claude', 'projects', 'proj-a', 'session1.jsonl');
    writeJsonl(
      recentFile,
      [
        '{not valid json',
        {
          type: 'user',
          timestamp: todayTs,
          message: { role: 'user', content: 'SECRET_PROMPT_SHOULD_NOT_APPEAR' },
        },
        {
          type: 'assistant',
          timestamp: todayTs,
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-5-6',
            content: 'SECRET_RESPONSE_SHOULD_NOT_APPEAR',
            usage: {
              input_tokens: 1000,
              output_tokens: 100,
              cache_creation_input_tokens: 200,
              cache_read_input_tokens: 500,
            },
          },
        },
        // Duplicate message.id with updated final usage (should win)
        {
          type: 'assistant',
          timestamp: todayTs,
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-5-6',
            usage: {
              input_tokens: 1000,
              output_tokens: 400,
              cache_creation_input_tokens: 200,
              cache_read_input_tokens: 500,
            },
          },
        },
        {
          type: 'assistant',
          timestamp: threeDaysAgoTs,
          message: {
            id: 'msg_2',
            model: 'claude-haiku-5-5',
            usage: {
              input_tokens: 2000,
              output_tokens: 1000,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
        },
      ],
      now - 1000
    );

    // File older than 7 days must be ignored even if its inner JSON has a recent timestamp.
    const oldFile = path.join(homeDir, '.claude', 'projects', 'proj-b', 'stale.jsonl');
    writeJsonl(
      oldFile,
      [
        {
          type: 'assistant',
          timestamp: todayTs,
          message: {
            id: 'msg_old',
            model: 'claude-fable-5-2',
            usage: {
              input_tokens: 999999,
              output_tokens: 999999,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
        },
      ],
      tenDaysAgoMs
    );

    const report = await getTokenUsage({ homeDir, now });
    assert.deepEqual(report.cacheRateAssumptions, { read: 0.1, write: 1.25 });

    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes('SECRET_PROMPT_SHOULD_NOT_APPEAR'));
    assert.ok(!serialized.includes('SECRET_RESPONSE_SHOULD_NOT_APPEAR'));

    const todayClaude = report.windows.today.providers.find((p) => p.provider === 'claude');
    assert.equal(todayClaude.status, 'ok');
    assert.equal(todayClaude.totals.inputTokens, 1000);
    assert.equal(todayClaude.totals.outputTokens, 400);
    assert.equal(todayClaude.totals.cacheWriteTokens, 200);
    assert.equal(todayClaude.totals.cacheReadTokens, 500);
    assert.equal(todayClaude.totals.totalTokens, 2100);
    assert.equal(todayClaude.totals.hasUnpriced, false);
    assertClose(
      todayClaude.totals.costUsd,
      (1000 * 2 + 500 * 0.2 + 200 * 2.5 + 400 * 10) / 1000000
    );

    const weekClaude = report.windows.last7d.providers.find((p) => p.provider === 'claude');
    assert.equal(weekClaude.totals.inputTokens, 3000);
    assert.equal(weekClaude.totals.outputTokens, 1400);
    assert.equal(weekClaude.byModel.length, 2);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('codex takes last total_token_usage per rollout, subtracts cached input, and flags unknown models', async () => {
  const homeDir = createTempHome();
  try {
    const now = new Date(2026, 4, 10, 15, 0, 0).getTime();
    const todayTs = new Date(2026, 4, 10, 11, 0, 0).toISOString();

    const file1 = path.join(homeDir, '.codex', 'sessions', '2026', '05', '10', 'rollout-1.jsonl');
    writeJsonl(
      file1,
      [
        {
          timestamp: todayTs,
          type: 'turn_context',
          payload: { model: 'gpt-6.1-sol', prompt: 'SECRET_CODEX_TEXT' },
        },
        {
          timestamp: todayTs,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 1000,
                cached_input_tokens: 400,
                cache_write_input_tokens: 100,
                output_tokens: 50,
              },
            },
          },
        },
        // Cumulative total — only this last row should be kept
        {
          timestamp: todayTs,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 5000,
                cached_input_tokens: 2000,
                cache_write_input_tokens: 500,
                output_tokens: 1000,
              },
            },
          },
        },
      ],
      now - 1000
    );

    const file2 = path.join(homeDir, '.codex', 'sessions', '2026', '05', '10', 'rollout-2.jsonl');
    writeJsonl(
      file2,
      [
        {
          timestamp: todayTs,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model: 'mystery-model-9',
              total_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 300, // clamp uncached input >= 0
                cache_write_input_tokens: 0,
                output_tokens: 200,
              },
            },
          },
        },
      ],
      now - 1000
    );

    const report = await getTokenUsage({ homeDir, now });
    assert.ok(!JSON.stringify(report).includes('SECRET_CODEX_TEXT'));

    const codex = report.windows.today.providers.find((p) => p.provider === 'codex');
    assert.equal(codex.status, 'ok');
    assert.equal(codex.totals.inputTokens, 2500);
    assert.equal(codex.totals.cacheReadTokens, 2300);
    assert.equal(codex.totals.cacheWriteTokens, 500);
    assert.equal(codex.totals.outputTokens, 1200);
    assert.equal(codex.totals.hasUnpriced, true);

    const sol = codex.byModel.find((m) => m.model === 'gpt-6.1-sol');
    assert.equal(sol.inputTokens, 2500);
    assert.equal(sol.hasUnpriced, false);
    assertClose(sol.costUsd, (2500 * 2 + 2000 * 0.2 + 500 * 2.5 + 1000 * 10) / 1000000);

    const mystery = codex.byModel.find((m) => m.model === 'mystery-model-9');
    assert.equal(mystery.inputTokens, 0);
    assert.equal(mystery.costUsd, null);
    assert.equal(mystery.hasUnpriced, true);

    // Subtotal from priced model is kept, with hasUnpriced flagging partial pricing.
    assertClose(codex.totals.costUsd, sol.costUsd);
    assert.equal(report.windows.today.totals.hasUnpriced, true);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('missing dirs and empty grok sessions yield unavailable; antigravity always emits no-data note', async () => {
  const homeDir = createTempHome();
  try {
    const now = new Date(2026, 4, 10, 15, 0, 0).getTime();
    const emptyUpdates = path.join(homeDir, '.grok', 'sessions', 'ws', 'sess1', 'updates.jsonl');
    writeJsonl(emptyUpdates, [{ type: 'other_event', text: 'ignored' }], now - 1000);

    const report = await getTokenUsage({ homeDir, now });
    assert.deepEqual(
      report.windows.today.providers.map((p) => p.provider),
      ['claude', 'codex', 'antigravity', 'grok']
    );

    const claude = report.windows.today.providers[0];
    const codex = report.windows.today.providers[1];
    const antigravity = report.windows.today.providers[2];
    const grok = report.windows.today.providers[3];

    assert.equal(claude.status, 'unavailable');
    assert.equal(codex.status, 'unavailable');
    assert.equal(antigravity.status, 'unavailable');
    assert.equal(antigravity.note, 'No token data available');
    assert.equal(antigravity.totals.costUsd, null);
    assert.equal(antigravity.totals.totalTokens, 0);
    assert.equal(grok.status, 'unavailable');
    assert.equal(report.windows.today.totals.costUsd, null);
    assert.equal(report.windows.today.totals.hasUnpriced, false);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('grok parses turn_completed modelUsage entries when present', async () => {
  const homeDir = createTempHome();
  try {
    const now = new Date(2026, 4, 10, 15, 0, 0).getTime();
    const todayTs = new Date(2026, 4, 10, 12, 0, 0).toISOString();

    const updatesFile = path.join(homeDir, '.grok', 'sessions', 'ws', 'sess2', 'updates.jsonl');
    writeJsonl(
      updatesFile,
      [
        {
          type: 'turn_completed',
          timestamp: todayTs,
          modelUsage: {
            'grok-test-model': {
              inputTokens: 1200,
              outputTokens: 300,
              cachedReadTokens: 400,
              reasoningTokens: 50,
            },
          },
        },
      ],
      now - 1000
    );

    const report = await getTokenUsage({ homeDir, now });
    const grok = report.windows.today.providers.find((p) => p.provider === 'grok');
    assert.equal(grok.status, 'ok');
    assert.equal(grok.totals.inputTokens, 1200);
    assert.equal(grok.totals.outputTokens, 300);
    assert.equal(grok.totals.cacheReadTokens, 400);
    assert.equal(grok.totals.totalTokens, 1900);
    assert.equal(grok.totals.costUsd, null);
    assert.equal(grok.totals.hasUnpriced, true);
    assert.equal(report.windows.today.totals.costUsd, null);
    assert.equal(report.windows.today.totals.hasUnpriced, true);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('window totals stay null when only unpriced models appear alongside an empty ok provider', async () => {
  const homeDir = createTempHome();
  try {
    const now = new Date(2026, 4, 10, 15, 0, 0).getTime();
    const todayTs = new Date(2026, 4, 10, 12, 0, 0).toISOString();

    // Empty Claude directory -> status 'ok' with 0 records
    fs.mkdirSync(path.join(homeDir, '.claude', 'projects'), { recursive: true });

    // Unknown model in Codex
    const rolloutFile = path.join(homeDir, '.codex', 'sessions', 'rollout-u.jsonl');
    writeJsonl(
      rolloutFile,
      [
        {
          timestamp: todayTs,
          payload: {
            info: {
              total_token_usage: {
                input_tokens: 500,
                cached_input_tokens: 0,
                output_tokens: 100,
              },
            },
          },
        },
      ],
      now - 1000
    );

    const report = await getTokenUsage({ homeDir, now });
    const claude = report.windows.today.providers.find((p) => p.provider === 'claude');
    const codex = report.windows.today.providers.find((p) => p.provider === 'codex');

    assert.equal(claude.status, 'ok');
    assert.equal(claude.totals.costUsd, 0);
    assert.equal(codex.status, 'ok');
    assert.equal(codex.byModel[0].model, 'unknown');
    assert.equal(codex.totals.costUsd, null);
    assert.equal(codex.totals.hasUnpriced, true);
    assert.equal(report.windows.today.totals.costUsd, null);
    assert.equal(report.windows.today.totals.hasUnpriced, true);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('codex attributes cumulative deltas to event timestamps, model switches, and resets', async () => {
  const homeDir = createTempHome();
  try {
    const now = new Date(2026, 4, 10, 15, 0, 0).getTime();
    const eightDaysAgoTs = new Date(2026, 4, 2, 10, 0, 0).toISOString();
    const yesterdayTs = new Date(2026, 4, 9, 10, 0, 0).toISOString();
    const todayTs = new Date(2026, 4, 10, 10, 0, 0).toISOString();

    const file1 = path.join(homeDir, '.codex', 'sessions', 'rollout-windowed.jsonl');
    writeJsonl(
      file1,
      [
        { timestamp: eightDaysAgoTs, type: 'turn_context', payload: { model: 'gpt-6.1-sol' } },
        {
          timestamp: eightDaysAgoTs,
          payload: {
            info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } },
          },
        },
        {
          timestamp: yesterdayTs,
          payload: {
            info: { total_token_usage: { input_tokens: 150, cached_input_tokens: 0, output_tokens: 20 } },
          },
        },
        {
          timestamp: todayTs,
          payload: {
            info: { total_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 35 } },
          },
        },
      ],
      now - 1000
    );

    const file2 = path.join(homeDir, '.codex', 'sessions', 'rollout-switch.jsonl');
    writeJsonl(
      file2,
      [
        { timestamp: todayTs, type: 'turn_context', payload: { model: 'gpt-6.1-sol' } },
        {
          timestamp: todayTs,
          payload: {
            info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 } },
          },
        },
        { timestamp: todayTs, type: 'turn_context', payload: { model: 'gpt-6.2-astra' } },
        {
          timestamp: todayTs,
          payload: {
            info: { total_token_usage: { input_tokens: 1500, cached_input_tokens: 0, output_tokens: 300 } },
          },
        },
        // Cumulative drop -> treated as fresh delta on active model (gpt-6.2-astra).
        {
          timestamp: todayTs,
          payload: {
            info: { total_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 50 } },
          },
        },
      ],
      now - 1000
    );

    const report = await getTokenUsage({ homeDir, now });
    const todayCodex = report.windows.today.providers.find((p) => p.provider === 'codex');
    const weekCodex = report.windows.last7d.providers.find((p) => p.provider === 'codex');

    assert.equal(todayCodex.totals.inputTokens, 1750);
    assert.equal(todayCodex.totals.outputTokens, 365);
    assert.equal(weekCodex.totals.inputTokens, 1800);
    assert.equal(weekCodex.totals.outputTokens, 375);

    const todaySol = todayCodex.byModel.find((m) => m.model === 'gpt-6.1-sol');
    const todayAstra = todayCodex.byModel.find((m) => m.model === 'gpt-6.2-astra');
    assert.equal(todaySol.inputTokens, 1050);
    assert.equal(todaySol.outputTokens, 115);
    assert.equal(todayAstra.inputTokens, 700);
    assert.equal(todayAstra.outputTokens, 250);
    assertClose(todayCodex.totals.costUsd, 0.01885);

    const weekSol = weekCodex.byModel.find((m) => m.model === 'gpt-6.1-sol');
    assert.equal(weekSol.inputTokens, 1100);
    assert.equal(weekSol.outputTokens, 125);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('grok preserves event totals when modelUsage metadata lacks valid counts', async () => {
  const homeDir = createTempHome();
  try {
    const now = new Date(2026, 4, 10, 15, 0, 0).getTime();
    const todayTs = new Date(2026, 4, 10, 12, 0, 0).toISOString();

    const updatesFile = path.join(homeDir, '.grok', 'sessions', 'ws', 'sess-meta', 'updates.jsonl');
    writeJsonl(
      updatesFile,
      [
        {
          type: 'turn_completed',
          timestamp: todayTs,
          inputTokens: 300,
          outputTokens: 100,
          modelUsage: { 'grok-solo': { tier: 'pro' } },
        },
        {
          type: 'turn_completed',
          timestamp: todayTs,
          inputTokens: 200,
          outputTokens: 50,
          modelUsage: [{ model: 'grok-a' }, { model: 'grok-b' }],
        },
        {
          type: 'turn_completed',
          timestamp: todayTs,
          inputTokens: 100,
          outputTokens: 40,
          modelUsage: { 'grok-null': { inputTokens: null, outputTokens: undefined } },
        },
      ],
      now - 1000
    );

    const report = await getTokenUsage({ homeDir, now });
    const grok = report.windows.today.providers.find((p) => p.provider === 'grok');
    assert.equal(grok.status, 'ok');
    assert.equal(grok.totals.inputTokens, 600);
    assert.equal(grok.totals.outputTokens, 190);
    assert.equal(grok.byModel.length, 3);

    assert.equal(grok.byModel.find((m) => m.model === 'grok-solo').inputTokens, 300);
    assert.equal(grok.byModel.find((m) => m.model === 'grok-null').inputTokens, 100);
    assert.equal(grok.byModel.find((m) => m.model === 'unknown').inputTokens, 200);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('grok skips symlinked updates.jsonl and junctioned session directory', async () => {
  const root = createTempHome();
  const origLstat = fs.promises.lstat;
  try {
    const homeDir = path.join(root, 'home');
    const secretDir = path.join(root, 'secret');
    const now = new Date(2026, 4, 10, 15, 0, 0).getTime();
    const todayTs = new Date(2026, 4, 10, 12, 0, 0).toISOString();

    const secretFile = path.join(secretDir, 'updates.jsonl');
    writeJsonl(
      secretFile,
      [{ type: 'turn_completed', timestamp: todayTs, inputTokens: 123456, outputTokens: 10 }],
      now - 1000
    );

    const wsDir = path.join(homeDir, '.grok', 'sessions', 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.symlinkSync(
      secretDir,
      path.join(wsDir, 'linked-sess'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );

    const updatesFile = path.join(wsDir, 'file-sess', 'updates.jsonl');
    fs.mkdirSync(path.dirname(updatesFile), { recursive: true });
    let usedRealFileSymlink = false;
    try {
      fs.symlinkSync(secretFile, updatesFile, 'file');
      usedRealFileSymlink = true;
    } catch (err) {
      if (!err || (err.code !== 'EPERM' && err.code !== 'EACCES')) {
        throw err;
      }
      writeJsonl(
        updatesFile,
        [{ type: 'turn_completed', timestamp: todayTs, inputTokens: 123456, outputTokens: 10 }],
        now - 1000
      );
    }

    if (!usedRealFileSymlink) {
      const targetResolved = path.resolve(updatesFile);
      fs.promises.lstat = async (p, ...args) => {
        if (path.resolve(String(p)) === targetResolved) {
          return {
            isSymbolicLink: () => true,
            isFile: () => true,
            isDirectory: () => false,
            mtimeMs: now - 1000,
          };
        }
        return origLstat.call(fs.promises, p, ...args);
      };
    }

    const report = await getTokenUsage({ homeDir, now });
    const grok = report.windows.today.providers.find((p) => p.provider === 'grok');
    assert.equal(grok.status, 'unavailable');
    assert.equal(grok.totals.totalTokens, 0);
  } finally {
    fs.promises.lstat = origLstat;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unreadable eligible logs return error and partial failures mark incomplete scan', async () => {
  const homeDir = createTempHome();
  const origCreateReadStream = fs.createReadStream;
  try {
    const now = new Date(2026, 4, 10, 15, 0, 0).getTime();
    const todayTs = new Date(2026, 4, 10, 12, 0, 0).toISOString();

    const codexBad = path.join(homeDir, '.codex', 'sessions', 'rollout-bad.jsonl');
    const claudeBad = path.join(homeDir, '.claude', 'projects', 'p', 'bad.jsonl');
    const grokBad = path.join(homeDir, '.grok', 'sessions', 'ws', 's', 'updates.jsonl');
    writeJsonl(codexBad, [{ timestamp: todayTs }], now - 1000);
    writeJsonl(claudeBad, [{ timestamp: todayTs }], now - 1000);
    writeJsonl(grokBad, [{ timestamp: todayTs }], now - 1000);

    const blocked = new Set([
      path.resolve(codexBad),
      path.resolve(claudeBad),
      path.resolve(grokBad),
    ]);
    fs.createReadStream = function patchedCreateReadStream(filePath, opts) {
      if (blocked.has(path.resolve(String(filePath)))) {
        const err = new Error('EACCES secret-user@example.com');
        err.code = 'EACCES';
        throw err;
      }
      return origCreateReadStream.call(fs, filePath, opts);
    };

    const allBad = await getTokenUsage({ homeDir, now });
    const codexErr = allBad.windows.today.providers.find((p) => p.provider === 'codex');
    const claudeErr = allBad.windows.today.providers.find((p) => p.provider === 'claude');
    const grokErr = allBad.windows.today.providers.find((p) => p.provider === 'grok');

    assert.equal(codexErr.status, 'error');
    assert.equal(codexErr.error, 'Failed to read Codex session logs');
    assert.equal(claudeErr.status, 'error');
    assert.equal(claudeErr.error, 'Failed to read Claude project logs');
    assert.equal(grokErr.status, 'error');
    assert.equal(grokErr.error, 'Failed to read Grok session logs');
    assert.ok(!JSON.stringify(allBad).includes('secret-user@example.com'));

    // Add one readable Codex rollout -> ok with incomplete-scan note.
    const codexGood = path.join(homeDir, '.codex', 'sessions', 'rollout-good.jsonl');
    writeJsonl(
      codexGood,
      [
        { timestamp: todayTs, type: 'turn_context', payload: { model: 'gpt-6.1-sol' } },
        {
          timestamp: todayTs,
          payload: {
            info: { total_token_usage: { input_tokens: 400, cached_input_tokens: 0, output_tokens: 50 } },
          },
        },
      ],
      now - 1000
    );

    const partial = await getTokenUsage({ homeDir, now });
    const codexPartial = partial.windows.today.providers.find((p) => p.provider === 'codex');
    assert.equal(codexPartial.status, 'ok');
    assert.match(codexPartial.note, /Incomplete scan/);
    assert.equal(codexPartial.totals.inputTokens, 400);
    assert.equal(codexPartial.totals.outputTokens, 50);
  } finally {
    fs.createReadStream = origCreateReadStream;
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('grok uses per-model rows only when they carry input or output counts', async () => {
  const homeDir = createTempHome();
  try {
    const now = new Date(2026, 4, 10, 15, 0, 0).getTime();
    const todayTs = new Date(2026, 4, 10, 12, 0, 0).toISOString();

    const updatesFile = path.join(homeDir, '.grok', 'sessions', 'ws', 'sess-in-out', 'updates.jsonl');
    writeJsonl(
      updatesFile,
      [
        {
          type: 'turn_completed',
          timestamp: todayTs,
          inputTokens: 400,
          outputTokens: 120,
          modelUsage: { 'grok-reasoner': { reasoningTokens: 80 } },
        },
        {
          type: 'turn_completed',
          timestamp: todayTs,
          inputTokens: 250,
          outputTokens: 60,
          modelUsage: [{ model: 'grok-cache', cachedReadTokens: 50, cacheWriteTokens: 10 }],
        },
        {
          type: 'turn_completed',
          timestamp: todayTs,
          inputTokens: 999,
          outputTokens: 999,
          modelUsage: [
            { model: 'grok-usable', inputTokens: 100, outputTokens: 20 },
            { model: 'grok-only-reasoning', reasoningTokens: 30 },
          ],
        },
      ],
      now - 1000
    );

    const report = await getTokenUsage({ homeDir, now });
    const grok = report.windows.today.providers.find((p) => p.provider === 'grok');
    assert.equal(grok.status, 'ok');
    assert.equal(grok.totals.inputTokens, 750);
    assert.equal(grok.totals.outputTokens, 200);
    assert.equal(grok.byModel.length, 3);
    assert.equal(grok.byModel.find((m) => m.model === 'grok-reasoner').inputTokens, 400);
    assert.equal(grok.byModel.find((m) => m.model === 'grok-cache').outputTokens, 60);
    assert.equal(grok.byModel.find((m) => m.model === 'grok-usable').inputTokens, 100);
    assert.equal(grok.byModel.find((m) => m.model === 'grok-only-reasoning'), undefined);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('codex keeps previous cumulative values for missing fields and resets only on real decrease', async () => {
  const homeDir = createTempHome();
  try {
    const now = new Date(2026, 4, 10, 15, 0, 0).getTime();
    const todayTs = new Date(2026, 4, 10, 12, 0, 0).toISOString();

    const rolloutFile = path.join(homeDir, '.codex', 'sessions', 'rollout-partial-fields.jsonl');
    writeJsonl(
      rolloutFile,
      [
        { timestamp: todayTs, type: 'turn_context', payload: { model: 'gpt-6.1-sol' } },
        {
          timestamp: todayTs,
          payload: {
            info: {
              total_token_usage: {
                input_tokens: 1000,
                cached_input_tokens: 400,
                cache_write_input_tokens: 100,
                output_tokens: 200,
              },
            },
          },
        },
        // Omitted cache fields must preserve prev (400 / 100) and NOT reset.
        {
          timestamp: todayTs,
          payload: {
            info: {
              total_token_usage: {
                input_tokens: 1500,
                output_tokens: 300,
              },
            },
          },
        },
        // Present cached_input_tokens advances relative to preserved 400.
        {
          timestamp: todayTs,
          payload: {
            info: {
              total_token_usage: {
                input_tokens: 1800,
                cached_input_tokens: 450,
                output_tokens: 350,
              },
            },
          },
        },
        // Real decrease in input_tokens resets baseline cleanly (missing fields start at 0).
        {
          timestamp: todayTs,
          payload: {
            info: {
              total_token_usage: {
                input_tokens: 200,
                output_tokens: 50,
              },
            },
          },
        },
        // Real decrease in explicit cached_input_tokens (0 < 50) resets baseline.
        {
          timestamp: todayTs,
          payload: {
            info: {
              total_token_usage: {
                input_tokens: 250,
                cached_input_tokens: 50,
                output_tokens: 60,
              },
            },
          },
        },
        {
          timestamp: todayTs,
          payload: {
            info: {
              total_token_usage: {
                input_tokens: 300,
                cached_input_tokens: 0,
                output_tokens: 70,
              },
            },
          },
        },
      ],
      now - 1000
    );

    const report = await getTokenUsage({ homeDir, now });
    const codex = report.windows.today.providers.find((p) => p.provider === 'codex');
    assert.equal(codex.status, 'ok');
    // Deltas:
    // 1: raw 1000, cr 400, cw 100, out 200 -> in 500
    // 2: raw 500,  cr 0,   cw 0,   out 100 -> in 500
    // 3: raw 300,  cr 50,  cw 0,   out 50  -> in 250
    // 4: raw 200,  cr 0,   cw 0,   out 50  -> in 200 (reset)
    // 5: raw 50,   cr 50,  cw 0,   out 10  -> in 0
    // 6: raw 300,  cr 0,   cw 0,   out 70  -> in 300 (reset on explicit 0 < 50)
    assert.equal(codex.totals.inputTokens, 1750);
    assert.equal(codex.totals.cacheReadTokens, 500);
    assert.equal(codex.totals.cacheWriteTokens, 100);
    assert.equal(codex.totals.outputTokens, 480);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
