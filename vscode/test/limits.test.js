'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const { getLimits: getClaudeLimits } = require('../src/limits/claude');
const { getLimits: getCodexLimits } = require('../src/limits/codex');
const { getLimits: getAntigravityLimits } = require('../src/limits/antigravity');
const { getLimits: getGrokLimits } = require('../src/limits/grok');
const { getLimits: getGrokBotLimits } = require('../src/limits/grok-bot');
const { getLimits: getCopilotLimits } = require('../src/limits/copilot');
const { getAllLimits } = require('../src/limits');

const FIXED_NOW_ISO = '2026-12-23T15:00:00.000Z';
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);

function makeTempFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-usage-limits-'));
  const homeDir = path.join(root, 'home');
  const tmpDir = path.join(root, 'tmp');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, homeDir, tmpDir };
}

function writeFile(filePath, content, mtimeMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  if (typeof mtimeMs === 'number') {
    const time = new Date(mtimeMs);
    fs.utimesSync(filePath, time, time);
  }
}

test('claude selects newest binary, passes safe flags, parses only matching usage lines', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  const olderBin = path.join(
    homeDir,
    '.vscode',
    'extensions',
    'anthropic.claude-code-2.2.0-win32-x64',
    'resources',
    'native-binary',
    'claude.exe'
  );
  const newerBin = path.join(
    homeDir,
    '.vscode',
    'extensions',
    'anthropic.claude-code-2.10.1-win32-x64',
    'resources',
    'native-binary',
    'claude.exe'
  );
  writeFile(olderBin, 'old', FIXED_NOW_MS);
  writeFile(newerBin, 'new', FIXED_NOW_MS - 10000);

  let seenCall = null;
  const execFile = (file, args, opts, cb) => {
    seenCall = { file, args, opts };
    const payload = {
      result: [
        'Account: user@example.com',
        'Last prompt: Current session: 99% used - resets never',
        'Current session: 42% used - resets 3pm (America/New_York)',
        'Current week (all models): 18% used · day 4 of 7 · resets Dec 27 at 5pm',
        'Current week (Sonnet only): 105% used (resets Jan 2 at 9am)',
        'Current week (Fable): 12.5% used (day 2 of 7, resets in 5d 4h)',
        'Current incomplete: 55% used',
        'Some unrelated secret message text',
      ].join('\n'),
    };
    cb(null, JSON.stringify(payload), '');
  };

  const snap = await getClaudeLimits({ homeDir, tmpDir, now: FIXED_NOW_MS, execFile });

  assert.equal(seenCall.file, newerBin);
  assert.deepEqual(seenCall.args, [
    '-p',
    '/usage',
    '--output-format',
    'json',
    '--no-session-persistence',
  ]);
  assert.equal(seenCall.opts.cwd, tmpDir);
  assert.equal(seenCall.opts.windowsHide, true);
  assert.ok(typeof seenCall.opts.timeout === 'number' && seenCall.opts.timeout > 0);

  assert.equal(snap.provider, 'claude');
  assert.equal(snap.label, 'Claude Code');
  assert.equal(snap.status, 'ok');
  assert.equal(snap.plan, null);
  assert.equal(snap.fetchedAt, FIXED_NOW_ISO);
  assert.equal(snap.sourceAgeSec, null);
  assert.equal(snap.error, null);
  assert.equal(snap.windows.length, 4);

  assert.deepEqual(snap.windows[0], {
    id: 'session',
    label: '5-hour (session)',
    usedPercent: 42,
    resetText: '3pm (America/New_York)',
    resetAt: null,
    stale: false,
    detail: null,
  });
  assert.deepEqual(snap.windows[1], {
    id: 'week-all-models',
    label: 'Weekly (all models)',
    usedPercent: 18,
    resetText: 'Dec 27 at 5pm',
    resetAt: null,
    stale: false,
    detail: 'day 4 of 7',
  });
  assert.deepEqual(snap.windows[2], {
    id: 'week-sonnet-only',
    label: 'Week (Sonnet only)',
    usedPercent: 100,
    resetText: 'Jan 2 at 9am',
    resetAt: null,
    stale: false,
    detail: null,
  });
  assert.deepEqual(snap.windows[3], {
    id: 'week-fable',
    label: 'Week (Fable)',
    usedPercent: 12.5,
    resetText: 'in 5d 4h',
    resetAt: null,
    stale: false,
    detail: 'day 2 of 7',
  });

  const serialized = JSON.stringify(snap);
  assert.ok(!serialized.includes('user@example.com'));
  assert.ok(!serialized.includes('secret message text'));
});

test('claude returns unavailable when binary is missing and error on bad JSON', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);

  const missing = await getClaudeLimits({ homeDir, tmpDir, now: FIXED_NOW_MS });
  assert.equal(missing.status, 'unavailable');
  assert.deepEqual(missing.windows, []);
  assert.ok(missing.error);

  const binPath = path.join(
    homeDir,
    '.vscode',
    'extensions',
    'anthropic.claude-code-1.0.0',
    'resources',
    'native-binary',
    'claude.exe'
  );
  writeFile(binPath, 'bin', FIXED_NOW_MS);

  const badJson = await getClaudeLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    execFile: (_f, _a, _o, cb) => cb(null, 'not-json', ''),
  });
  assert.equal(badJson.status, 'error');
  assert.deepEqual(badJson.windows, []);
  assert.ok(badJson.error);
});

test('claude emits session window with null resetText when resets is absent', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  const binPath = path.join(
    homeDir,
    '.vscode',
    'extensions',
    'anthropic.claude-code-1.0.0',
    'resources',
    'native-binary',
    'claude.exe'
  );
  writeFile(binPath, 'bin', FIXED_NOW_MS);

  const snap = await getClaudeLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    execFile: (_f, _a, _o, cb) =>
      cb(
        null,
        JSON.stringify({
          result: 'Current session: 0% used',
        }),
        ''
      ),
  });

  assert.equal(snap.status, 'ok');
  assert.deepEqual(snap.windows, [
    {
      id: 'session',
      label: '5-hour (session)',
      usedPercent: 0,
      resetText: null,
      resetAt: null,
      stale: false,
      detail: null,
    },
  ]);
});

test('codex streams newest rollout, marks passed reset stale at 0%, reports sourceAgeSec', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);

  const pastResetSec = Math.floor((FIXED_NOW_MS - 3600 * 1000) / 1000);
  const futureResetSec = Math.floor((FIXED_NOW_MS + 7200 * 1000) / 1000);

  const oldRollout = path.join(homeDir, '.codex', 'sessions', '2026', '12', 'rollout-old.jsonl');
  const newRollout = path.join(homeDir, '.codex', 'sessions', '2026', '12', '23', 'rollout-new.jsonl');

  writeFile(
    oldRollout,
    JSON.stringify({
      payload: {
        rate_limits: {
          plan_type: 'free',
          primary: { used_percent: 99, window_minutes: 300, resets_at: futureResetSec },
        },
      },
    }) + '\n',
    FIXED_NOW_MS - 600 * 1000
  );

  writeFile(
    newRollout,
    [
      JSON.stringify({
        payload: {
          message: 'SUPER_SECRET_USER_PROMPT',
          rate_limits: {
            plan_type: 'plus',
            primary: { used_percent: 10, window_minutes: 300, resets_at: pastResetSec },
          },
        },
      }),
      '{not valid json',
      JSON.stringify({
        payload: {
          message: 'ANOTHER_SECRET_PROMPT',
          rate_limits: {
            plan_type: 'pro',
            primary: { used_percent: 65, window_minutes: 300, resets_at: pastResetSec },
            secondary: { used_percent: 34.5, window_minutes: 10080, resets_at: futureResetSec },
          },
        },
      }),
      JSON.stringify({ payload: { rate_limits: null, text: 'ignore me' } }),
    ].join('\n') + '\n',
    FIXED_NOW_MS - 125 * 1000
  );

  const snap = await getCodexLimits({ homeDir, tmpDir, now: FIXED_NOW_MS });

  assert.equal(snap.provider, 'codex');
  assert.equal(snap.label, 'OpenAI Codex');
  assert.equal(snap.status, 'ok');
  assert.equal(snap.plan, 'pro');
  assert.equal(snap.fetchedAt, FIXED_NOW_ISO);
  assert.equal(snap.sourceAgeSec, 125);
  assert.equal(snap.error, null);
  assert.equal(snap.windows.length, 2);

  assert.deepEqual(snap.windows[0], {
    id: 'primary',
    label: 'Primary (5h)',
    usedPercent: 0,
    resetText: new Date(pastResetSec * 1000).toISOString(),
    resetAt: new Date(pastResetSec * 1000).toISOString(),
    stale: true,
    detail: null,
  });
  assert.deepEqual(snap.windows[1], {
    id: 'secondary',
    label: 'Secondary (Weekly)',
    usedPercent: 34.5,
    resetText: new Date(futureResetSec * 1000).toISOString(),
    resetAt: new Date(futureResetSec * 1000).toISOString(),
    stale: false,
    detail: null,
  });

  const serialized = JSON.stringify(snap);
  assert.ok(!serialized.includes('SUPER_SECRET_USER_PROMPT'));
  assert.ok(!serialized.includes('ANOTHER_SECRET_PROMPT'));
});

test('codex returns unavailable when no rollout files exist', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  const snap = await getCodexLimits({ homeDir, tmpDir, now: FIXED_NOW_MS });
  assert.equal(snap.status, 'unavailable');
  assert.equal(snap.sourceAgeSec, null);
  assert.deepEqual(snap.windows, []);
});

function fakeAppServer(result, opts = {}) {
  const state = { kills: 0 };
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {
      state.kills += 1;
    };
    child.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const { id } = JSON.parse(line);
        if (id === 1) {
          child.stdout.write(`${JSON.stringify({ id: 1, ...(opts.init || { result: {} }) })}\n`);
        }
        if (id === 2) child.stdout.write(`${JSON.stringify({ id: 2, ...result })}\n`);
      }
    });
    return child;
  };
  spawn.state = state;
  return spawn;
}

function writeCodexExe(homeDir) {
  writeFile(path.join(homeDir, 'AppData', 'Local', 'OpenAI', 'Codex', 'bin', 'abc', 'codex.exe'), '');
}

test('codex prefers live app-server limits over rollout files', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  writeCodexExe(homeDir);
  const resetsAt = Math.floor(FIXED_NOW_MS / 1000) + 3600;
  writeFile(
    path.join(homeDir, '.codex', 'sessions', 'rollout-local.jsonl'),
    JSON.stringify({
      payload: {
        rate_limits: {
          plan_type: 'plus',
          primary: { used_percent: 99, window_minutes: 300, resets_at: resetsAt },
        },
      },
    }) + '\n',
    FIXED_NOW_MS - 30 * 1000
  );
  const spawn = fakeAppServer({
    result: {
      rateLimits: {
        planType: 'team',
        primary: { usedPercent: 8, windowDurationMins: 300, resetsAt },
        secondary: { usedPercent: 88, windowDurationMins: 10080, resetsAt },
      },
    },
  });

  const snap = await getCodexLimits({ homeDir, tmpDir, now: FIXED_NOW_MS, spawn });

  assert.equal(snap.status, 'ok');
  assert.equal(snap.plan, 'team');
  assert.equal(snap.sourceAgeSec, null);
  assert.equal(spawn.state.kills, 1);
  assert.deepEqual(
    snap.windows.map((w) => [w.label, w.usedPercent, w.stale]),
    [['Primary (5h)', 8, false], ['Secondary (Weekly)', 88, false]]
  );
});

test('codex falls back cleanly on app-server stream/init errors and empty newest rollout', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  writeCodexExe(homeDir);
  const dir = path.join(homeDir, '.codex', 'sessions');
  const primary = { used_percent: 20, window_minutes: 300, resets_at: FIXED_NOW_MS / 1000 + 60 };
  writeFile(
    path.join(dir, 'rollout-old.jsonl'),
    JSON.stringify({ payload: { rate_limits: { primary } } }),
    FIXED_NOW_MS - 600 * 1000
  );
  writeFile(
    path.join(dir, 'rollout-empty-limits.jsonl'),
    JSON.stringify({ payload: { rate_limits: {} } }),
    FIXED_NOW_MS - 10 * 1000
  );
  writeFile(path.join(dir, 'rollout-new.jsonl'), '{"payload":{}}', FIXED_NOW_MS - 5 * 1000);

  const initErrSpawn = fakeAppServer({}, { init: { error: { message: 'init failed' } } });
  const snap = await getCodexLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    timeoutMs: 5000,
    spawn: initErrSpawn,
  });

  assert.equal(snap.status, 'ok');
  assert.equal(snap.sourceAgeSec, 600);
  assert.equal(snap.windows[0].usedPercent, 20);
  assert.equal(initErrSpawn.state.kills, 1);

  const brokenStreamSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.write = () => {
      throw new Error('EPIPE');
    };
    child.kill = () => {};
    return child;
  };
  const fallbackSnap = await getCodexLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    spawn: brokenStreamSpawn,
  });
  assert.equal(fallbackSnap.status, 'ok');
  assert.equal(fallbackSnap.windows[0].usedPercent, 20);
});

test('codex parses trailing app-server response on close and reports null sourceAgeSec when no rollout matches', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  writeCodexExe(homeDir);
  const resetsAt = Math.floor(FIXED_NOW_MS / 1000) + 3600;
  const trailingSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    child.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const { id } = JSON.parse(line);
        if (id === 1) child.stdout.write('{"id":1,"result":{}}\n');
        if (id === 2) {
          child.stdout.write(
            JSON.stringify({
              id: 2,
              result: {
                rateLimits: {
                  planType: 'pro',
                  primary: { usedPercent: 15, windowDurationMins: 300, resetsAt },
                },
              },
            })
          );
          child.emit('exit', 0);
          child.emit('close', 0);
        }
      }
    });
    return child;
  };

  const liveSnap = await getCodexLimits({ homeDir, tmpDir, now: FIXED_NOW_MS, spawn: trailingSpawn });
  assert.equal(liveSnap.status, 'ok');
  assert.equal(liveSnap.windows[0].usedPercent, 15);

  writeFile(
    path.join(homeDir, '.codex', 'sessions', 'rollout-only-empty.jsonl'),
    '{"payload":{}}\n',
    FIXED_NOW_MS - 300 * 1000
  );
  const noneSnap = await getCodexLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    spawn: fakeAppServer({ error: { message: 'nope' } }),
  });
  assert.equal(noneSnap.status, 'unavailable');
  assert.equal(noneSnap.sourceAgeSec, null);
});

test('antigravity maps buckets and ignores missing or 1970 reset_time', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  const futureReset = '2026-12-24T01:00:00Z';
  const pastReset = '2026-12-22T01:00:00Z';

  let seenCall = null;
  const execFile = (file, args, opts, cb) => {
    seenCall = { file, args, opts };
    const payload = {
      command: {
        data: {
          plan: 'ultra',
          groups: [
            {
              id: 'gemini',
              label: 'Gemini',
              buckets: [
                {
                  id: '5h',
                  window: '5h',
                  remaining_fraction: 0.7,
                  reset_time: futureReset,
                },
                {
                  id: 'unused-epoch',
                  window: 'weekly',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
                {
                  id: 'unused-missing',
                  window: 'daily',
                  remaining_fraction: 0.25,
                },
                {
                  id: 'expired',
                  window: 'burst',
                  remaining_fraction: 0.1,
                  reset_time: pastReset,
                },
              ],
            },
          ],
        },
      },
    };
    cb(null, JSON.stringify(payload), '');
  };

  const snap = await getAntigravityLimits({ homeDir, tmpDir, now: FIXED_NOW_MS, execFile });

  assert.equal(seenCall.file, path.join(homeDir, '.gemini', 'bin', 'agy.exe'));
  assert.deepEqual(seenCall.args, ['usage', '--json']);
  assert.equal(seenCall.opts.windowsHide, true);
  assert.ok(seenCall.opts.timeout > 0);

  assert.equal(snap.provider, 'antigravity');
  assert.equal(snap.label, 'Antigravity');
  assert.equal(snap.status, 'ok');
  assert.equal(snap.plan, 'ultra');
  assert.equal(snap.sourceAgeSec, null);
  assert.equal(snap.windows.length, 4);

  assert.equal(snap.windows[0].usedPercent, 30);
  assert.equal(snap.windows[0].resetAt, new Date(futureReset).toISOString());
  assert.equal(snap.windows[0].stale, false);

  assert.equal(snap.windows[1].usedPercent, 0);
  assert.equal(snap.windows[1].resetAt, null);
  assert.equal(snap.windows[1].resetText, null);
  assert.equal(snap.windows[1].stale, false);

  assert.equal(snap.windows[2].usedPercent, 75);
  assert.equal(snap.windows[2].resetAt, null);
  assert.equal(snap.windows[2].resetText, null);
  assert.equal(snap.windows[2].stale, false);

  assert.equal(snap.windows[3].usedPercent, 0);
  assert.equal(snap.windows[3].resetAt, new Date(pastReset).toISOString());
  assert.equal(snap.windows[3].stale, true);
});

test('antigravity orders 5h bucket before weekly within each group while keeping group order', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  const futureReset = '2026-12-24T01:00:00Z';

  const execFile = (_file, _args, _opts, cb) => {
    const payload = {
      command: {
        data: {
          plan: 'ultra',
          groups: [
            {
              id: 'gemini',
              label: 'Gemini',
              buckets: [
                { id: 'weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: futureReset },
                { id: '5h', window: '5h', remaining_fraction: 0.6, reset_time: futureReset },
              ],
            },
            {
              id: 'claude',
              label: 'Claude',
              buckets: [
                { id: 'weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: futureReset },
                { id: '5h', window: '5h', remaining_fraction: 0.5, reset_time: futureReset },
              ],
            },
          ],
        },
      },
    };
    cb(null, JSON.stringify(payload), '');
  };

  const snap = await getAntigravityLimits({ homeDir, tmpDir, now: FIXED_NOW_MS, execFile });

  assert.deepEqual(
    snap.windows.map((w) => w.id),
    ['gemini-5h', 'gemini-weekly', 'claude-5h', 'claude-weekly']
  );
});

test('grok handles ok response with partialFailure, stale reset, service error, and ENOENT', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  const futureReset = '2026-12-24T12:00:00Z';

  let seenCall = null;
  const okSnap = await getGrokLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    execFile: (file, args, opts, cb) => {
      seenCall = { file, args, opts };
      cb(
        null,
        JSON.stringify({
          status: 'ok',
          plan: 'SuperGrok',
          usedPercent: 58.25,
          resetsAt: futureReset,
          partialFailure: 'Heavy quota unavailable',
        }),
        ''
      );
    },
  });

  assert.equal(seenCall.file, path.join(homeDir, '.grok', 'bin', 'grok.exe'));
  assert.deepEqual(seenCall.args, ['usage', '--json']);
  assert.equal(seenCall.opts.windowsHide, true);
  assert.ok(seenCall.opts.timeout > 0);
  assert.equal(okSnap.status, 'ok');
  assert.equal(okSnap.plan, 'SuperGrok');
  assert.equal(okSnap.windows[0].usedPercent, 58.25);
  assert.equal(okSnap.windows[0].resetAt, new Date(futureReset).toISOString());
  assert.equal(okSnap.windows[0].stale, false);
  assert.equal(okSnap.windows[0].detail, 'Partial failure reported');
  assert.ok(!okSnap.windows[0].detail.includes('Heavy quota unavailable'));

  const staleSnap = await getGrokLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    execFile: (_f, _a, _o, cb) =>
      cb(
        null,
        JSON.stringify({
          status: 'ok',
          plan: 'SuperGrok',
          usedPercent: 80,
          resetsAt: '2026-12-20T00:00:00Z',
        }),
        ''
      ),
  });
  assert.equal(staleSnap.status, 'ok');
  assert.equal(staleSnap.windows[0].usedPercent, 0);
  assert.equal(staleSnap.windows[0].stale, true);

  const nonOkSnap = await getGrokLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    execFile: (_f, _a, _o, cb) =>
      cb(
        null,
        JSON.stringify({
          status: 'degraded',
          plan: 'SuperGrok',
          partialFailure: 'Background service down',
        }),
        ''
      ),
  });
  assert.equal(nonOkSnap.status, 'error');
  assert.equal(nonOkSnap.error, 'Grok usage unavailable (partial failure)');
  assert.ok(!nonOkSnap.error.includes('Background service down'));

  const failSnap = await getGrokLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    execFile: (_f, _a, _o, cb) => cb(new Error('Service unreachable'), '', ''),
  });
  assert.equal(failSnap.status, 'error');
  assert.equal(failSnap.error, 'Grok CLI failed');
  assert.ok(!failSnap.error.includes('Service unreachable'));

  const missingSnap = await getGrokLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    execFile: (_f, _a, _o, cb) => {
      const err = new Error('spawn ENOENT');
      err.code = 'ENOENT';
      cb(err, '', '');
    },
  });
  assert.equal(missingSnap.status, 'error');
  assert.equal(missingSnap.error, 'Grok CLI not found');
});

test('Grok Bot reads its bridge, preserving date-only resets and optional usage details', async () => {
  const resetAt = '2026-12-30T15:00:00Z';
  const usage = {
    plan: 'SuperGrok',
    weeklyUsagePercent: 15.37939167022705,
    weeklyLimit: null,
    onDemandMonthlyLimit: 'None',
    resetDate: 'Dec 30',
    resetsIn: '7 days',
    usagePeriod: 'Dec 23 – Dec 30',
    resetAt: null,
    tokens: null,
  };
  const opts = {
    now: FIXED_NOW_MS,
    execFile(file, args, options, cb) {
      assert.equal(path.basename(file), 'grokbot.exe');
      const timeout = opts.timeoutMs ?? 12000;
      const expectedArgs = ['usage', '--json', '--summary', '--timeout', timeout === 12000 ? '10' : '1'];
      if (opts.grokBotInteractive) expectedArgs.push('--activate');
      assert.deepEqual(args, expectedArgs);
      assert.equal(options.timeout, timeout);
      assert.equal(options.windowsHide, true);
      assert.equal(options.shell, undefined);
      queueMicrotask(() => cb(null, JSON.stringify(usage), ''));
    },
  };
  const snap = await getGrokBotLimits(opts);
  assert.equal(snap.plan, 'SuperGrok');
  assert.equal(snap.status, 'ok');
  assert.deepEqual(snap.windows, [{
    id: 'weekly',
    label: 'Weekly usage',
    usedPercent: 15.38,
    resetText: 'on Dec 30 (in 7 days)',
    resetAt: null,
    stale: false,
    detail: 'Dec 23 – Dec 30 · On-demand monthly limit: None',
  }]);
  Object.assign(usage, { resetAt, weeklyLimit: '200 messages', tokens: { inputTokens: 42 } });
  const exact = await getGrokBotLimits(opts);
  assert.equal(exact.windows[0].resetAt, '2026-12-30T15:00:00.000Z');
  assert.match(exact.windows[0].detail, /Weekly limit: 200 messages/);
  assert.match(exact.windows[0].detail, /Input tokens: 42/);
  const expired = await getGrokBotLimits({ ...opts, now: resetAt });
  assert.equal(expired.windows[0].stale, true);
  assert.match(expired.windows[0].detail, /Last reported: 15.38% used/);

  Object.assign(usage, {
    weeklyUsagePercent: 0,
    resetDate: null,
    resetAt: null,
    resetsIn: null,
    weeklyLimit: null,
    onDemandMonthlyLimit: null,
    usagePeriod: null,
    tokens: null,
  });
  opts.timeoutMs = 1800;
  opts.grokBotInteractive = true;
  const summary = await getGrokBotLimits(opts);
  assert.equal(summary.status, 'ok');
  assert.equal(summary.plan, 'SuperGrok');
  assert.equal(summary.windows[0].usedPercent, 0);
  assert.equal(summary.windows[0].resetText, null);
  assert.equal(summary.windows[0].resetAt, null);
  assert.equal(summary.windows[0].detail, null);
});

test('Grok Bot prefers live usage and keeps desktop fallback separate', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  const original = process.env.CODEX_HOME;
  process.env.CODEX_HOME = homeDir;
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = original;
  });
  const script = path.join(homeDir, 'skills', 'agent-team', 'scripts', 'Read-GrokBuildVisibleUsage.ps1');
  writeFile(script, '', FIXED_NOW_MS);
  let primary = { plan: 'SuperGrok', weeklyUsagePercent: 24 };
  const desktop = { installed: true, visible: true, plan: 'Premium Active', usedPercent: 0,
    resetText: 'Weekly usage resets on Jan 7', error: null };
  let desktopCalls = 0;
  const options = { homeDir, tmpDir, now: FIXED_NOW_MS, execFile(file, args, opts, cb) {
    if (file.endsWith('powershell.exe')) {
      assert.equal(args.at(-1), script);
      assert.equal(opts.timeout, 4000);
      desktopCalls++;
      cb(null, JSON.stringify(desktop), '');
    } else {
      cb(null, JSON.stringify(primary), '');
    }
  } };
  assert.equal((await getGrokBotLimits(options)).windows[0].usedPercent, 24);
  assert.equal(desktopCalls, 0);

  primary.resetAt = '2026-12-20T12:00:00Z';
  const stale = await getGrokBotLimits(options);
  assert.equal(stale.windows[0].stale, true);
  assert.equal(stale.plan, 'SuperGrok');
  assert.deepEqual(stale.grokBuildFallback, {
    plan: 'Premium Active', usedPercent: 0, resetText: 'Weekly usage resets on Jan 7',
  });

  primary = { weeklyUsagePercent: null };
  desktop.resetText = null;
  const missing = await getGrokBotLimits(options);
  assert.deepEqual(missing.windows, []);
  assert.equal(missing.grokBuildFallback.resetText, null);
  desktop.visible = false;
  assert.equal((await getGrokBotLimits(options)).grokBuildFallback, undefined);
});

test('Grok Bot retains the last reading as stale when its bridge times out', async (t) => {
  let error = null;
  t.mock.method(childProcess, 'execFile', (_file, _args, _opts, cb) => {
    cb(error, '{"plan":"SuperGrok","weeklyUsagePercent":24,"resetDate":"Dec 30"}', '');
  });
  assert.equal((await getGrokBotLimits({ now: FIXED_NOW_MS })).status, 'ok');

  error = Object.assign(new Error('terminated'), { killed: true });
  const stale = await getGrokBotLimits({ now: FIXED_NOW_MS + 30000 });
  assert.equal(stale.plan, 'SuperGrok');
  assert.equal(stale.status, 'unavailable');
  assert.equal(stale.sourceAgeSec, 30);
  assert.equal(stale.error, 'Command timed out');
  assert.deepEqual(stale.windows, [{
    id: 'weekly',
    label: 'Weekly usage',
    usedPercent: 0,
    resetText: null,
    resetAt: null,
    stale: true,
    detail: 'Last reported: 24% used',
  }]);

  error = Object.assign(new Error('not installed'), { code: 'ENOENT' });
  assert.deepEqual((await getGrokBotLimits()).windows, []);
});

test('Grok Bot reports unavailable and invalid results without fabricated usage', async () => {
  const invalidJson = await getGrokBotLimits({
    execFile: (_f, _a, _o, cb) => cb(null, 'unexpected output', ''),
  });
  assert.equal(invalidJson.status, 'error');
  assert.equal(invalidJson.error, 'Invalid JSON from Grok Bot bridge');
  const unavailable = await getGrokBotLimits({
    execFile: (_f, _a, _o, cb) => cb(null, '{"plan":"SuperGrok","weeklyUsagePercent":null}', ''),
  });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.plan, 'SuperGrok');
  assert.deepEqual(unavailable.windows, []);
});

test('Copilot maps shared reader quotas, preserving exhaustion, unlimited, and unknown values', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  const savedCodexHome = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  t.after(() => {
    if (savedCodexHome !== undefined) process.env.CODEX_HOME = savedCodexHome;
  });
  const reader = path.join(homeDir, '.codex', 'skills', 'agent-team', 'scripts', 'copilot-usage', 'read.mjs');
  const snapMissing = await getCopilotLimits({ homeDir, tmpDir });
  assert.equal(snapMissing.status, 'unavailable');
  writeFile(reader, '', FIXED_NOW_MS);
  const options = {
    homeDir, tmpDir, now: FIXED_NOW_MS,
    execFile(_file, args, opts, cb) {
      assert.deepEqual(args, [reader]);
      assert.equal(opts.timeout, 16000);
      assert.equal(opts.shell, undefined);
      cb(null, JSON.stringify({
        agent: 'copilot', available: true,
        windows: [
          { id: 'quota:chat', sourceId: 'chat', remainingPercent: 97.9 },
          { id: 'quota:completions', sourceId: 'completions', remainingPercent: 100 },
          { id: 'quota:premium_interactions', sourceId: 'premium_interactions', remainingPercent: 0 },
          { id: 'weekly', unlimited: true, remainingPercent: 100 },
          { id: 'monthly', remainingPercent: null },
        ],
      }), '');
    },
  };
  const snap = await getCopilotLimits(options);
  assert.equal(snap.status, 'ok');
  assert.equal(snap.plan, null);
  assert.deepEqual(snap.windows.map(({ id, label, usedPercent, resetAt, detail }) =>
    [id, label, usedPercent, resetAt, detail]), [
    ['quota:chat', 'Chat', 2.1, null, null],
    ['quota:completions', 'Completions', 0, null, null],
    ['quota:premium_interactions', 'Premium interactions', 100, null, null],
    ['weekly', 'Weekly', null, null, 'Unlimited'],
    ['monthly', 'Monthly', null, null, 'Usage unavailable'],
  ]);
  const denied = await getCopilotLimits({
    ...options,
    execFile: (_file, _args, _opts, cb) => cb(null,
      '{"agent":"copilot","available":false,"reason":"quota_access_denied","windows":[]}', ''),
  });
  assert.equal(denied.status, 'unavailable');
  assert.equal(denied.error, 'Copilot quota access was denied');
});

test('getAllLimits returns providers in order and isolates failures', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);

  const claudeBin = path.join(
    homeDir,
    '.vscode',
    'extensions',
    'anthropic.claude-code-1.0.0',
    'resources',
    'native-binary',
    'claude.exe'
  );
  writeFile(claudeBin, 'bin', FIXED_NOW_MS);

  const rolloutPath = path.join(homeDir, '.codex', 'sessions', 'rollout-1.jsonl');
  const futureSec = Math.floor((FIXED_NOW_MS + 3600 * 1000) / 1000);
  writeFile(
    rolloutPath,
    JSON.stringify({
      payload: {
        rate_limits: {
          plan_type: 'plus',
          primary: { used_percent: 20, window_minutes: 300, resets_at: futureSec },
        },
      },
    }) + '\n',
    FIXED_NOW_MS - 10 * 1000
  );

  const execFile = (file, _args, _opts, cb) => {
    if (file.endsWith('grokbot.exe')) {
      cb(Object.assign(new Error('not installed'), { code: 'ENOENT' }), '', '');
      return;
    }
    if (file.endsWith('claude.exe')) {
      throw new Error('Unexpected sync throw');
    }
    if (file.endsWith('agy.exe')) {
      const err = new Error('not installed');
      err.code = 'ENOENT';
      cb(err, '', '');
      return;
    }
    cb(null, JSON.stringify({ status: 'ok', plan: 'SuperGrok', usedPercent: 12 }), '');
  };

  const results = await getAllLimits({ homeDir, tmpDir, now: FIXED_NOW_MS, execFile });

  assert.deepEqual(
    results.map((r) => r.provider),
    ['claude', 'codex', 'antigravity', 'grok', 'grok-bot', 'copilot']
  );
  assert.equal(results[0].status, 'error');
  assert.equal(results[0].error, 'Claude Code CLI failed');
  assert.ok(!results[0].error.includes('Unexpected sync throw'));
  assert.equal(results[1].status, 'ok');
  assert.equal(results[1].windows[0].usedPercent, 20);
  assert.equal(results[2].status, 'unavailable');
  assert.equal(results[3].status, 'ok');
  assert.equal(results[3].windows[0].usedPercent, 12);
  assert.equal(results[4].status, 'unavailable');
  assert.deepEqual(results[4].windows, []);
  assert.equal(results[4].error, 'Grok Bot bridge not found');
});

test('provider errors never leak stderr, err.message, emails, or Grok free-form text', async (t) => {
  const { homeDir, tmpDir } = makeTempFixture(t);
  const claudeBin = path.join(
    homeDir,
    '.vscode',
    'extensions',
    'anthropic.claude-code-1.0.0',
    'resources',
    'native-binary',
    'claude.exe'
  );
  writeFile(claudeBin, 'bin', FIXED_NOW_MS);

  const claudeSnap = await getClaudeLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    execFile: (_f, _a, _o, cb) => cb(new Error('Command failed: stderr secret@example.com'), '', 'secret@example.com'),
  });
  assert.equal(claudeSnap.status, 'error');
  assert.equal(claudeSnap.error, 'Claude Code CLI failed');
  assert.ok(!JSON.stringify(claudeSnap).includes('secret@example.com'));

  const agySnap = await getAntigravityLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    execFile: (_f, _a, _o, cb) => {
      const err = new Error('timeout for user@example.com');
      err.code = 'ETIMEDOUT';
      cb(err, '', 'user@example.com');
    },
  });
  assert.equal(agySnap.status, 'error');
  assert.equal(agySnap.error, 'Command timed out');
  assert.ok(!JSON.stringify(agySnap).includes('user@example.com'));

  const grokSnap = await getGrokLimits({
    homeDir,
    tmpDir,
    now: FIXED_NOW_MS,
    execFile: (_f, _a, _o, cb) =>
      cb(
        null,
        JSON.stringify({
          status: 'error',
          error: 'token invalid for bob@example.com',
          message: 'internal detail',
          partialFailure: { message: 'alice@example.com failed' },
        }),
        ''
      ),
  });
  assert.equal(grokSnap.status, 'error');
  assert.equal(grokSnap.error, 'Grok usage unavailable (partial failure)');
  const grokSerialized = JSON.stringify(grokSnap);
  assert.ok(!grokSerialized.includes('bob@example.com'));
  assert.ok(!grokSerialized.includes('alice@example.com'));
  assert.ok(!grokSerialized.includes('internal detail'));
});

test('codex requires finite numeric used_percent and skips symlinked/junctioned rollout dirs', async (t) => {
  const { root, homeDir, tmpDir } = makeTempFixture(t);
  const futureSec = Math.floor((FIXED_NOW_MS + 3600 * 1000) / 1000);

  const badRollout = path.join(homeDir, '.codex', 'sessions', 'rollout-null.jsonl');
  writeFile(
    badRollout,
    JSON.stringify({
      payload: {
        rate_limits: {
          plan_type: 'plus',
          primary: { used_percent: null, window_minutes: 300, resets_at: futureSec },
          secondary: { used_percent: '25', window_minutes: 10080, resets_at: futureSec },
        },
      },
    }) + '\n',
    FIXED_NOW_MS - 1000
  );

  const invalidOnly = await getCodexLimits({ homeDir, tmpDir, now: FIXED_NOW_MS });
  assert.equal(invalidOnly.status, 'error');
  assert.deepEqual(invalidOnly.windows, []);

  const partialRollout = path.join(homeDir, '.codex', 'sessions', 'rollout-partial.jsonl');
  writeFile(
    partialRollout,
    JSON.stringify({
      payload: {
        rate_limits: {
          plan_type: 'plus',
          primary: { used_percent: null, window_minutes: 300, resets_at: futureSec },
          secondary: { used_percent: 25, window_minutes: 10080, resets_at: futureSec },
        },
      },
    }) + '\n',
    FIXED_NOW_MS
  );

  const partialSnap = await getCodexLimits({ homeDir, tmpDir, now: FIXED_NOW_MS });
  assert.equal(partialSnap.status, 'ok');
  assert.equal(partialSnap.windows.length, 1);
  assert.equal(partialSnap.windows[0].id, 'secondary');
  assert.equal(partialSnap.windows[0].usedPercent, 25);

  const isolatedHome = path.join(root, 'home-symlink');
  const sessionsDir = path.join(isolatedHome, '.codex', 'sessions');
  const secretDir = path.join(root, 'secret-codex');
  fs.mkdirSync(sessionsDir, { recursive: true });
  writeFile(
    path.join(secretDir, 'rollout-secret.jsonl'),
    JSON.stringify({
      payload: {
        rate_limits: {
          plan_type: 'pro',
          primary: { used_percent: 99, window_minutes: 300, resets_at: futureSec },
        },
      },
    }) + '\n',
    FIXED_NOW_MS
  );
  fs.symlinkSync(
    secretDir,
    path.join(sessionsDir, 'linked'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  const linkedSnap = await getCodexLimits({ homeDir: isolatedHome, tmpDir, now: FIXED_NOW_MS });
  assert.equal(linkedSnap.status, 'unavailable');
  assert.deepEqual(linkedSnap.windows, []);
});
