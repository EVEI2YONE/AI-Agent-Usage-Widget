'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const snapshot = require('../src/snapshot');
const cli = require('../src/cli');

function makeTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-usage-snapshot-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeErr(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function sampleLimits(percent = 42) {
  return [
    {
      provider: 'claude',
      label: 'Claude Code',
      status: 'ok',
      plan: 'Max',
      fetchedAt: '2026-12-23T20:00:00.000Z',
      sourceAgeSec: null,
      windows: [
        {
          id: 'session',
          label: 'Session',
          usedPercent: percent,
          resetText: '5:30pm',
          resetAt: null,
          stale: false,
          detail: null,
        },
      ],
      error: null,
    },
  ];
}

function sampleTokens(totalTokens = 1200) {
  return {
    generatedAt: '2026-12-23T20:00:00.000Z',
    cacheRateAssumptions: { read: 0.1, write: 1.25 },
    windows: {
      today: {
        providers: [],
        totals: {
          inputTokens: totalTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens,
          costUsd: 0.05,
          hasUnpriced: false,
        },
      },
      last7d: {
        providers: [],
        totals: {
          inputTokens: totalTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens,
          costUsd: 0.05,
          hasUnpriced: false,
        },
      },
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('snapshot module has no vscode dependency', () => {
  const origLoad = Module._load;
  const modPath = require.resolve('../src/snapshot');
  delete require.cache[modPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') {
      throw new Error('snapshot.js must not require vscode');
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    const loaded = require('../src/snapshot');
    assert.equal(typeof loaded.writeSnapshot, 'function');
  } finally {
    Module._load = origLoad;
    delete require.cache[modPath];
  }
});

test('getSnapshotPath points to <home>/.agent-usage/usage.json', () => {
  const home = path.join('C:', 'fake-home');
  assert.equal(
    snapshot.getSnapshotPath(home),
    path.join(home, '.agent-usage', 'usage.json')
  );
});

test('buildSnapshot emits only schema fields and normalizes missing halves', () => {
  const built = snapshot.buildSnapshot(
    {
      refreshIntervalMinutes: 10,
      limitsUpdatedAt: '2026-12-23T20:00:00.000Z',
      tokensUpdatedAt: null,
      limits: sampleLimits(),
      tokens: null,
      email: 'user@example.com',
      message: 'secret prompt',
      filePath: 'C:\\secret\\path.jsonl',
    },
    { updatedAt: '2026-12-23T20:01:00.000Z' }
  );

  assert.deepEqual(Object.keys(built).sort(), [
    'agents',
    'limits',
    'limitsUpdatedAt',
    'refreshIntervalMinutes',
    'schemaVersion',
    'tokens',
    'tokensUpdatedAt',
    'updatedAt',
  ]);
  assert.equal(built.schemaVersion, 2);
  assert.equal(built.updatedAt, '2026-12-23T20:01:00.000Z');
  assert.equal(built.refreshIntervalMinutes, 10);
  assert.equal(built.limitsUpdatedAt, '2026-12-23T20:00:00.000Z');
  assert.equal(built.tokensUpdatedAt, null);
  assert.deepEqual(built.limits, sampleLimits());
  assert.equal(built.tokens, null);
  assert.equal(built.agents.length, 5);
  assert.deepEqual(
    built.agents.map((a) => `${a.agent}:${a.pool}`),
    ['claude:default', 'codex:default', 'agy:gemini', 'agy:claude-gpt', 'grok:default']
  );

  const defaults = snapshot.buildSnapshot({}, { updatedAt: '2026-12-23T20:02:00.000Z' });
  assert.deepEqual(defaults.limits, []);
  assert.equal(defaults.tokens, null);
  assert.equal(defaults.refreshIntervalMinutes, null);
  assert.equal(defaults.limitsUpdatedAt, null);
  assert.equal(defaults.tokensUpdatedAt, null);
  assert.equal(defaults.agents.length, 5);
  assert.ok(defaults.agents.every((a) => a.available === null && a.stale === true));
});

test('writeSnapshot writes atomically via temp file containing process.pid in same folder', async (t) => {
  const home = makeTempHome(t);
  const target = snapshot.getSnapshotPath(home);
  const events = [];

  const fakeFs = {
    mkdir: (...args) => fs.promises.mkdir(...args),
    writeFile: (tmpPath, content, enc) => {
      events.push({ op: 'writeFile', tmpPath });
      return fs.promises.writeFile(tmpPath, content, enc);
    },
    rename: (src, dest) => {
      events.push({ op: 'rename', src, dest });
      return fs.promises.rename(src, dest);
    },
    unlink: (p) => fs.promises.unlink(p),
  };

  const result = await snapshot.writeSnapshot(
    {
      refreshIntervalMinutes: 5,
      limitsUpdatedAt: '2026-12-23T20:00:00.000Z',
      tokensUpdatedAt: '2026-12-23T20:00:05.000Z',
      limits: sampleLimits(65),
      tokens: sampleTokens(3456),
    },
    { homeDir: home, fs: fakeFs, updatedAt: '2026-12-23T20:00:06.000Z' }
  );

  assert.equal(result.ok, true);
  assert.equal(result.path, target);
  assert.equal(events.length, 2);
  assert.equal(events[0].op, 'writeFile');
  assert.equal(events[1].op, 'rename');

  const tmpPath = events[0].tmpPath;
  assert.equal(path.dirname(tmpPath), path.dirname(target));
  assert.ok(path.basename(tmpPath).includes(String(process.pid)));
  assert.equal(events[1].src, tmpPath);
  assert.equal(events[1].dest, target);

  const dirEntries = fs.readdirSync(path.dirname(target));
  assert.deepEqual(dirEntries, ['usage.json']);

  const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(parsed.schemaVersion, 2);
  assert.equal(parsed.updatedAt, '2026-12-23T20:00:06.000Z');
  assert.equal(parsed.refreshIntervalMinutes, 5);
  assert.equal(parsed.agents.length, 5);
  assert.equal(parsed.limits[0].windows[0].usedPercent, 65);
  assert.equal(parsed.tokens.windows.today.totals.totalTokens, 3456);
});

test('writeSnapshot retries on EPERM, EACCES, and EBUSY then succeeds', async (t) => {
  const home = makeTempHome(t);
  const errors = [makeErr('EPERM'), makeErr('EACCES'), makeErr('EBUSY')];
  let renameCalls = 0;
  let unlinkCalls = 0;

  const fakeFs = {
    mkdir: (...args) => fs.promises.mkdir(...args),
    writeFile: (...args) => fs.promises.writeFile(...args),
    rename: async (src, dest) => {
      renameCalls += 1;
      if (errors.length > 0) {
        throw errors.shift();
      }
      return fs.promises.rename(src, dest);
    },
    unlink: async (p) => {
      unlinkCalls += 1;
      return fs.promises.unlink(p);
    },
  };

  const result = await snapshot.writeSnapshot(
    { refreshIntervalMinutes: 5, limits: sampleLimits(10), tokens: null },
    { homeDir: home, fs: fakeFs, retryDelaysMs: [0, 0, 0] }
  );

  assert.equal(result.ok, true);
  assert.equal(result.attempts, 4);
  assert.equal(renameCalls, 4);
  assert.equal(unlinkCalls, 0);
  assert.ok(fs.existsSync(snapshot.getSnapshotPath(home)));
});

test('writeSnapshot removes temp file and does not throw when retries are exhausted', async (t) => {
  const home = makeTempHome(t);
  const target = snapshot.getSnapshotPath(home);
  let renameCalls = 0;
  const unlinked = [];

  const fakeFs = {
    mkdir: (...args) => fs.promises.mkdir(...args),
    writeFile: (...args) => fs.promises.writeFile(...args),
    rename: async () => {
      renameCalls += 1;
      throw makeErr('EBUSY', 'file locked');
    },
    unlink: async (p) => {
      unlinked.push(p);
      return fs.promises.unlink(p);
    },
  };

  const result = await snapshot.writeSnapshot(
    { refreshIntervalMinutes: 5, limits: sampleLimits(10), tokens: null },
    { homeDir: home, fs: fakeFs, retryDelaysMs: [0, 0] }
  );

  assert.equal(result.ok, false);
  assert.equal(renameCalls, 3);
  assert.equal(unlinked.length, 1);
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), []);
});

test('writeSnapshot does not retry non-retryable errors and cleans up temp file', async (t) => {
  const home = makeTempHome(t);
  const target = snapshot.getSnapshotPath(home);
  let renameCalls = 0;
  let unlinkCalls = 0;

  const fakeFs = {
    mkdir: (...args) => fs.promises.mkdir(...args),
    writeFile: (...args) => fs.promises.writeFile(...args),
    rename: async () => {
      renameCalls += 1;
      throw makeErr('ENOSPC', 'disk full');
    },
    unlink: async (p) => {
      unlinkCalls += 1;
      return fs.promises.unlink(p);
    },
  };

  const result = await snapshot.writeSnapshot(
    { refreshIntervalMinutes: 5, limits: sampleLimits(10), tokens: null },
    { homeDir: home, fs: fakeFs, retryDelaysMs: [0, 0, 0] }
  );

  assert.equal(result.ok, false);
  assert.equal(renameCalls, 1);
  assert.equal(unlinkCalls, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), []);
});

test('writeSnapshot never throws on mkdir, writeFile, or JSON serialization failures', async (t) => {
  const home = makeTempHome(t);

  const mkdirFail = await snapshot.writeSnapshot(
    { refreshIntervalMinutes: 5 },
    {
      homeDir: home,
      fs: {
        mkdir: async () => {
          throw makeErr('EACCES', 'cannot mkdir');
        },
        writeFile: async () => {
          throw new Error('should not write');
        },
        rename: async () => {
          throw new Error('should not rename');
        },
        unlink: async () => {
          throw new Error('should not unlink');
        },
      },
    }
  );
  assert.equal(mkdirFail.ok, false);

  let writeUnlinked = 0;
  const writeFail = await snapshot.writeSnapshot(
    { refreshIntervalMinutes: 5 },
    {
      homeDir: home,
      fs: {
        mkdir: (...args) => fs.promises.mkdir(...args),
        writeFile: async () => {
          throw makeErr('EIO', 'io error');
        },
        rename: async () => {
          throw new Error('should not rename');
        },
        unlink: async () => {
          writeUnlinked += 1;
        },
      },
    }
  );
  assert.equal(writeFail.ok, false);
  assert.equal(writeUnlinked, 1);

  const circular = {};
  circular.self = circular;
  const jsonFail = await snapshot.writeSnapshot(
    { refreshIntervalMinutes: 5, limits: [circular] },
    { homeDir: home }
  );
  assert.equal(jsonFail.ok, false);
});

test('writeSnapshot serializes concurrent writes so the latest call wins', async (t) => {
  const home = makeTempHome(t);
  const firstEntered = deferred();
  const releaseFirst = deferred();
  let inFlight = 0;
  let maxInFlight = 0;
  let writeCount = 0;

  const fakeFs = {
    mkdir: (...args) => fs.promises.mkdir(...args),
    writeFile: async (tmpPath, content, enc) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      writeCount += 1;
      if (writeCount === 1) {
        firstEntered.resolve();
        await releaseFirst.promise;
      }
      await fs.promises.writeFile(tmpPath, content, enc);
    },
    rename: async (src, dest) => {
      await fs.promises.rename(src, dest);
      inFlight -= 1;
    },
    unlink: async (p) => {
      inFlight -= 1;
      return fs.promises.unlink(p);
    },
  };

  const p1 = snapshot.writeSnapshot(
    { refreshIntervalMinutes: 5, limits: sampleLimits(11), tokens: null },
    { homeDir: home, fs: fakeFs, updatedAt: '2026-12-23T20:00:01.000Z' }
  );
  await firstEntered.promise;

  const p2 = snapshot.writeSnapshot(
    { refreshIntervalMinutes: 5, limits: sampleLimits(22), tokens: sampleTokens(99) },
    { homeDir: home, fs: fakeFs, updatedAt: '2026-12-23T20:00:02.000Z' }
  );
  const p3 = snapshot.writeSnapshot(
    { refreshIntervalMinutes: 5, limits: sampleLimits(33), tokens: sampleTokens(777) },
    { homeDir: home, fs: fakeFs, updatedAt: '2026-12-23T20:00:03.000Z' }
  );

  // Give queued promises a tick to prove they are waiting on p1.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writeCount, 1);

  releaseFirst.resolve();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(maxInFlight, 1);

  const parsed = JSON.parse(fs.readFileSync(snapshot.getSnapshotPath(home), 'utf8'));
  assert.equal(parsed.updatedAt, '2026-12-23T20:00:03.000Z');
  assert.equal(parsed.limits[0].windows[0].usedPercent, 33);
  assert.equal(parsed.tokens.windows.today.totals.totalTokens, 777);
});

test('extension refreshes both halves without panel open, preserves other half, honors setting, and registers open command', async () => {
  const pkg = require('../package.json');
  assert.ok(pkg.activationEvents.includes('onStartupFinished'));
  assert.ok(pkg.activationEvents.includes('onCommand:agentUsageWidget.openSnapshot'));
  assert.equal(
    pkg.contributes.configuration.properties['agentUsageWidget.writeSnapshotFile'].default,
    true
  );
  const openCmdMeta = pkg.contributes.commands.find(
    (c) => c.command === 'agentUsageWidget.openSnapshot'
  );
  assert.ok(openCmdMeta);
  assert.equal(openCmdMeta.title, 'Open usage snapshot file');

  const commands = new Map();
  const openedDocs = [];
  const shownDocs = [];
  const infoMessages = [];
  const config = {
    refreshIntervalMinutes: 7,
    writeSnapshotFile: true,
  };
  let openDocError = null;
  let limitsCalls = 0;
  let tokensCalls = 0;
  let limitsGate = deferred();
  let tokensGate = deferred();
  const writes = [];
  const expectedSnapshotPath = path.join('C:', 'fake-home', '.agent-usage', 'usage.json');

  const fakeVscode = {
    StatusBarAlignment: { Left: 1 },
    Uri: {
      joinPath: (...parts) => parts.join('/'),
      file: (fsPath) => ({ fsPath, scheme: 'file' }),
    },
    window: {
      createStatusBarItem: () => ({
        text: '',
        tooltip: '',
        command: '',
        show() {},
        dispose() {},
      }),
      registerWebviewViewProvider: () => ({ dispose() {} }),
      showTextDocument: async (doc) => {
        shownDocs.push(doc);
      },
      showInformationMessage: async (msg) => {
        infoMessages.push(msg);
      },
    },
    commands: {
      registerCommand: (id, handler) => {
        commands.set(id, handler);
        return { dispose() {} };
      },
      executeCommand: async () => {},
    },
    workspace: {
      getConfiguration: () => ({
        get: (key, defaultValue) => (key in config ? config[key] : defaultValue),
      }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
      openTextDocument: async (uri) => {
        if (openDocError) {
          throw openDocError;
        }
        const doc = { uri };
        openedDocs.push(doc);
        return doc;
      },
    },
  };

  const fakeLimits = {
    getAllLimits: () => {
      limitsCalls += 1;
      return limitsGate.promise;
    },
  };
  const fakeTokens = {
    getTokenUsage: () => {
      tokensCalls += 1;
      return tokensGate.promise;
    },
  };
  const fakeSnapshot = {
    getSnapshotPath: () => expectedSnapshotPath,
    writeSnapshot: async (data) => {
      writes.push(data);
      return { ok: true, path: expectedSnapshotPath, attempts: 1 };
    },
  };

  const origLoad = Module._load;
  const origSetInterval = global.setInterval;
  const origClearInterval = global.clearInterval;
  const capturedIntervals = [];
  const extPath = require.resolve('../extension');
  delete require.cache[extPath];

  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return fakeVscode;
    if (request === './src/limits') return fakeLimits;
    if (request === './src/tokens') return fakeTokens;
    if (request === './src/snapshot') return fakeSnapshot;
    return origLoad.call(this, request, parent, isMain);
  };

  const subs = [];
  try {
    const ext = require('../extension');
    global.setInterval = (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      capturedIntervals.push(handle);
      return handle;
    };
    global.clearInterval = (handle) => {
      if (handle && typeof handle === 'object' && 'cleared' in handle) {
        handle.cleared = true;
        return;
      }
      return origClearInterval(handle);
    };

    // Never open the webview panel.
    ext.activate({ extensionUri: '/ext', subscriptions: subs });
    global.setInterval = origSetInterval;

    assert.equal(capturedIntervals.length, 1);
    assert.equal(capturedIntervals[0].ms, 7 * 60 * 1000);
    assert.equal(limitsCalls, 1);
    assert.equal(tokensCalls, 1);

    // Limits resolves first; tokens is still null.
    limitsGate.resolve(sampleLimits(15));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes.length, 1);
    assert.equal(writes[0].refreshIntervalMinutes, 7);
    assert.equal(writes[0].limits[0].windows[0].usedPercent, 15);
    assert.ok(writes[0].limitsUpdatedAt);
    assert.equal(writes[0].tokens, null);
    assert.equal(writes[0].tokensUpdatedAt, null);

    // Tokens resolves next; limits half is preserved.
    const firstLimitsUpdatedAt = writes[0].limitsUpdatedAt;
    tokensGate.resolve(sampleTokens(500));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes.length, 2);
    assert.equal(writes[1].limits[0].windows[0].usedPercent, 15);
    assert.equal(writes[1].limitsUpdatedAt, firstLimitsUpdatedAt);
    assert.equal(writes[1].tokens.windows.today.totals.totalTokens, 500);
    assert.ok(writes[1].tokensUpdatedAt);

    // Timer tick refreshes both again even with panel closed; limits write preserves tokens half.
    const firstTokensUpdatedAt = writes[1].tokensUpdatedAt;
    limitsGate = deferred();
    tokensGate = deferred();
    capturedIntervals[0].fn();
    assert.equal(limitsCalls, 2);
    assert.equal(tokensCalls, 2);

    limitsGate.resolve(sampleLimits(55));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes.length, 3);
    assert.equal(writes[2].limits[0].windows[0].usedPercent, 55);
    assert.equal(writes[2].tokens.windows.today.totals.totalTokens, 500);
    assert.equal(writes[2].tokensUpdatedAt, firstTokensUpdatedAt);

    // Disabling writeSnapshotFile suppresses writes.
    config.writeSnapshotFile = false;
    tokensGate.resolve(sampleTokens(900));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes.length, 3);

    // Open usage snapshot file command opens the file and handles missing file gracefully.
    const openHandler = commands.get('agentUsageWidget.openSnapshot');
    assert.equal(typeof openHandler, 'function');
    await openHandler();
    assert.equal(openedDocs.length, 1);
    assert.equal(openedDocs[0].uri.fsPath, expectedSnapshotPath);
    assert.equal(shownDocs.length, 1);

    openDocError = makeErr('ENOENT');
    await openHandler();
    assert.equal(infoMessages.length, 1);
    assert.match(infoMessages[0], /writeSnapshotFile/);
  } finally {
    for (const sub of subs) {
      if (sub && typeof sub.dispose === 'function') {
        sub.dispose();
      }
    }
    global.setInterval = origSetInterval;
    global.clearInterval = origClearInterval;
    Module._load = origLoad;
    delete require.cache[extPath];
  }
});

test('buildAgents maps all 5 quota pools accurately including Claude per-model weekly lines', () => {
  const now = '2026-12-23T20:00:00.000Z';
  const future = '2026-12-24T01:00:00.000Z';
  const weeklyFuture = '2026-12-28T01:00:00.000Z';

  const limits = [
    {
      provider: 'claude',
      status: 'ok',
      fetchedAt: now,
      windows: [
        {
          id: 'session',
          label: 'Session',
          usedPercent: 42,
          resetText: '3pm (America/New_York)',
          resetAt: null,
          stale: false,
        },
        {
          id: 'week-all-models',
          label: 'Week (all models)',
          usedPercent: 18,
          resetText: 'Dec 27 at 5pm',
          resetAt: null,
          stale: false,
        },
        {
          id: 'week-sonnet-only',
          label: 'Week (Sonnet only)',
          usedPercent: 100,
          resetText: 'Jan 2 at 9am',
          resetAt: null,
          stale: false,
        },
      ],
    },
    {
      provider: 'codex',
      status: 'ok',
      fetchedAt: now,
      windows: [
        {
          id: 'primary',
          label: 'Primary (5h)',
          usedPercent: 25,
          resetText: future,
          resetAt: future,
          stale: false,
        },
        {
          id: 'secondary',
          label: 'Secondary (Weekly)',
          usedPercent: 60.5,
          resetText: weeklyFuture,
          resetAt: weeklyFuture,
          stale: false,
        },
      ],
    },
    {
      provider: 'antigravity',
      status: 'ok',
      fetchedAt: now,
      windows: [
        {
          id: 'gemini-5h',
          label: 'Gemini 5h',
          usedPercent: 30,
          resetText: future,
          resetAt: future,
          stale: false,
        },
        {
          id: 'gemini-weekly',
          label: 'Gemini weekly',
          usedPercent: 20,
          resetText: weeklyFuture,
          resetAt: weeklyFuture,
          stale: false,
        },
        {
          id: 'claude-5h',
          label: 'Claude/GPT 5h',
          usedPercent: 100,
          resetText: future,
          resetAt: future,
          stale: false,
        },
        {
          id: 'claude-weekly',
          label: 'Claude/GPT weekly',
          usedPercent: 10,
          resetText: weeklyFuture,
          resetAt: weeklyFuture,
          stale: false,
        },
      ],
    },
    {
      provider: 'grok',
      status: 'ok',
      fetchedAt: now,
      windows: [
        {
          id: 'primary',
          label: 'Usage',
          usedPercent: 58.25,
          resetText: future,
          resetAt: future,
          stale: false,
        },
      ],
    },
  ];

  const agents = snapshot.buildAgents(limits, { now });
  assert.deepEqual(agents, [
    {
      agent: 'claude',
      pool: 'default',
      available: false,
      fiveHourRemainingPercent: 58,
      weeklyRemainingPercent: 82,
      otherRemainingPercent: null,
      tightestRemainingPercent: 0,
      tightestWindow: 'week-sonnet-only',
      resetsAt: null,
      resetText: 'Jan 2 at 9am',
      stale: false,
      asOf: now,
    },
    {
      agent: 'codex',
      pool: 'default',
      available: true,
      fiveHourRemainingPercent: 75,
      weeklyRemainingPercent: 39.5,
      otherRemainingPercent: null,
      tightestRemainingPercent: 39.5,
      tightestWindow: 'secondary',
      resetsAt: weeklyFuture,
      resetText: weeklyFuture,
      stale: false,
      asOf: now,
    },
    {
      agent: 'agy',
      pool: 'gemini',
      available: true,
      fiveHourRemainingPercent: 70,
      weeklyRemainingPercent: 80,
      otherRemainingPercent: null,
      tightestRemainingPercent: 70,
      tightestWindow: 'gemini-5h',
      resetsAt: future,
      resetText: future,
      stale: false,
      asOf: now,
    },
    {
      agent: 'agy',
      pool: 'claude-gpt',
      available: false,
      fiveHourRemainingPercent: 0,
      weeklyRemainingPercent: 90,
      otherRemainingPercent: null,
      tightestRemainingPercent: 0,
      tightestWindow: 'claude-5h',
      resetsAt: future,
      resetText: future,
      stale: false,
      asOf: now,
    },
    {
      agent: 'grok',
      pool: 'default',
      available: true,
      fiveHourRemainingPercent: null,
      weeklyRemainingPercent: null,
      otherRemainingPercent: 41.75,
      tightestRemainingPercent: 41.75,
      tightestWindow: 'primary',
      resetsAt: future,
      resetText: future,
      stale: false,
      asOf: now,
    },
  ]);
});

test('buildAgents keeps stale=true and never shows confirmed headroom for failed providers or passed resets', () => {
  const fetchedAt = '2026-12-23T18:00:00.000Z';
  const passedReset = '2026-12-23T19:00:00.000Z';
  const futureReset = '2026-12-24T19:00:00.000Z';
  const now = '2026-12-23T20:00:00.000Z';

  const limits = [
    {
      provider: 'claude',
      status: 'error',
      fetchedAt,
      windows: [],
      error: 'Claude Code CLI failed',
    },
    {
      provider: 'codex',
      status: 'ok',
      fetchedAt,
      windows: [
        {
          id: 'primary',
          label: 'Primary (5h)',
          usedPercent: 0,
          resetText: passedReset,
          resetAt: passedReset,
          stale: true,
        },
        {
          id: 'secondary',
          label: 'Secondary (Weekly)',
          usedPercent: 34.5,
          resetText: futureReset,
          resetAt: futureReset,
          stale: false,
        },
      ],
    },
    {
      provider: 'antigravity',
      status: 'ok',
      fetchedAt,
      windows: [
        {
          id: 'gemini-5h',
          label: 'Gemini 5h',
          usedPercent: 10,
          resetText: passedReset,
          resetAt: passedReset,
          stale: false, // Not marked stale at fetch time, but passed relative to `now`.
        },
      ],
    },
    {
      provider: 'grok',
      status: 'ok',
      fetchedAt,
      windows: [
        {
          id: 'primary',
          label: 'Usage',
          usedPercent: 0,
          resetText: passedReset,
          resetAt: passedReset,
          stale: true,
        },
      ],
    },
  ];

  const agents = snapshot.buildAgents(limits, { now });
  const byKey = new Map(agents.map((a) => [`${a.agent}:${a.pool}`, a]));

  assert.equal(byKey.get('claude:default').available, null);
  assert.equal(byKey.get('claude:default').stale, true);
  assert.equal(byKey.get('claude:default').tightestRemainingPercent, null);
  assert.equal(byKey.get('claude:default').asOf, fetchedAt);

  // One stale window + one fresh non-zero window -> stale=true, available=null, stale slot null.
  assert.equal(byKey.get('codex:default').available, null);
  assert.equal(byKey.get('codex:default').stale, true);
  assert.equal(byKey.get('codex:default').fiveHourRemainingPercent, null);
  assert.equal(byKey.get('codex:default').weeklyRemainingPercent, 65.5);
  assert.equal(byKey.get('codex:default').tightestRemainingPercent, 65.5);
  assert.equal(byKey.get('codex:default').tightestWindow, 'secondary');

  // Passed reset even when raw win.stale=false must still be stale with null remaining.
  assert.equal(byKey.get('agy:gemini').available, null);
  assert.equal(byKey.get('agy:gemini').stale, true);
  assert.equal(byKey.get('agy:gemini').fiveHourRemainingPercent, null);
  assert.equal(byKey.get('agy:gemini').tightestRemainingPercent, null);

  // Missing agy pool is unknown and stale.
  assert.equal(byKey.get('agy:claude-gpt').available, null);
  assert.equal(byKey.get('agy:claude-gpt').stale, true);
  assert.equal(byKey.get('agy:claude-gpt').asOf, fetchedAt);

  // Grok stale reset never looks like 100% confirmed headroom.
  assert.equal(byKey.get('grok:default').available, null);
  assert.equal(byKey.get('grok:default').stale, true);
  assert.equal(byKey.get('grok:default').otherRemainingPercent, null);
  assert.equal(byKey.get('grok:default').tightestRemainingPercent, null);
  assert.equal(byKey.get('grok:default').resetsAt, passedReset);

  // Fresh 0% remaining still forces available=false even when another window is stale.
  const zeroWithStale = snapshot.buildAgents(
    [
      {
        provider: 'codex',
        status: 'ok',
        fetchedAt,
        windows: [
          {
            id: 'primary',
            label: 'Primary (5h)',
            usedPercent: 0,
            resetText: passedReset,
            resetAt: passedReset,
            stale: true,
          },
          {
            id: 'secondary',
            label: 'Secondary (Weekly)',
            usedPercent: 100,
            resetText: futureReset,
            resetAt: futureReset,
            stale: false,
          },
        ],
      },
    ],
    { now }
  );
  const codex = zeroWithStale.find((a) => a.agent === 'codex');
  assert.equal(codex.available, false);
  assert.equal(codex.stale, true);
  assert.equal(codex.tightestRemainingPercent, 0);
});

test('cli writes usage.json, preserves tokens without --tokens, supports --full, and hides CLI errors', async (t) => {
  const home = makeTempHome(t);
  const target = snapshot.getSnapshotPath(home);
  const prevTokens = sampleTokens(2222);
  await snapshot.writeSnapshot(
    {
      refreshIntervalMinutes: 15,
      limitsUpdatedAt: '2026-12-23T19:00:00.000Z',
      tokensUpdatedAt: '2026-12-23T19:05:00.000Z',
      limits: sampleLimits(20),
      tokens: prevTokens,
    },
    { homeDir: home, updatedAt: '2026-12-23T19:05:00.000Z' }
  );

  let tokenCalls = 0;
  let out = '';
  let errOut = '';
  const code = await cli.runCli([], {
    homeDir: home,
    now: '2026-12-23T20:00:00.000Z',
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { errOut += s; } },
    getAllLimits: async () => sampleLimits(35),
    getTokenUsage: async () => {
      tokenCalls += 1;
      return sampleTokens(9999);
    },
  });

  assert.equal(code, 0);
  assert.equal(tokenCalls, 0);
  assert.equal(errOut, '');

  const summary = JSON.parse(out);
  assert.deepEqual(Object.keys(summary).sort(), ['agents', 'updatedAt']);
  assert.equal(summary.updatedAt, '2026-12-23T20:00:00.000Z');
  assert.equal(summary.agents[0].tightestRemainingPercent, 65);

  const saved = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(saved.schemaVersion, 2);
  assert.equal(saved.refreshIntervalMinutes, 15);
  assert.equal(saved.tokensUpdatedAt, '2026-12-23T19:05:00.000Z');
  assert.deepEqual(saved.tokens, prevTokens);

  out = '';
  errOut = '';
  const fullCode = await cli.runCli(['--tokens', '--full'], {
    homeDir: home,
    now: '2026-12-23T20:10:00.000Z',
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { errOut += s; } },
    getAllLimits: async () => sampleLimits(50),
    getTokenUsage: async () => {
      tokenCalls += 1;
      return sampleTokens(8888);
    },
  });

  assert.equal(fullCode, 0);
  assert.equal(tokenCalls, 1);
  assert.equal(errOut, '');
  const full = JSON.parse(out);
  assert.equal(full.schemaVersion, 2);
  assert.equal(full.tokensUpdatedAt, '2026-12-23T20:10:00.000Z');
  assert.equal(full.tokens.windows.today.totals.totalTokens, 8888);

  out = '';
  errOut = '';
  const failCode = await cli.runCli(['--tokens'], {
    homeDir: home,
    now: '2026-12-23T20:20:00.000Z',
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { errOut += s; } },
    getAllLimits: async () => {
      throw new Error('SECRET_CLI_OUTPUT user@example.com');
    },
    getTokenUsage: async () => {
      throw new Error('SECRET_TOKEN_ERROR');
    },
  });

  assert.equal(failCode, 1);
  assert.ok(!out.includes('SECRET_CLI_OUTPUT'));
  assert.ok(!errOut.includes('SECRET_CLI_OUTPUT'));
  assert.ok(!errOut.includes('SECRET_TOKEN_ERROR'));
  const failSummary = JSON.parse(out);
  assert.ok(failSummary.agents.every((a) => a.available === null && a.stale === true));
});
