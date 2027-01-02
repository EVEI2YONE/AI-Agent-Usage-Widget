'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const webview = require('../src/webview');

test('Grok Bot is shown in the panel without adding a status bar meter', () => {
  const bot = { provider: 'grok-bot', label: 'Grok Bot', status: 'unavailable', windows: [], error: 'Sign in to Grok Bot to read usage' };
  const html = webview.renderLimitsSection([bot]);
  assert.match(html, /<h2 class="card-title">Grok<\/h2>/);
  assert.match(html, /<h3 class="grok-entry-title">Grok Bot<\/h3>/);
  assert.match(html, /<h3 class="grok-entry-title">Grok Build<\/h3>/);
  assert.match(html, /Sign in to Grok Bot to read usage/);
  assert.equal((html.match(/<article /g) || []).length, 1);
  assert.equal(webview.formatStatusBarText([bot]), '');
});

test('Grok Bot renders date-only resets and hides the meter when displaying last reported usage', () => {
  const weekly = { label: 'Weekly usage', usedPercent: 15.38, resetText: 'on Jan 7 (in 7 days)' };
  const bot = { provider: 'grok-bot', plan: 'SuperGrok', status: 'ok', windows: [weekly] };
  const html = webview.renderLimitsSection([bot]);
  assert.match(html, /SuperGrok/);
  assert.match(html, /aria-valuenow="15.38"/);
  assert.match(html, /on Jan 7 \(in 7 days\)/);
  assert.doesNotMatch(html, /data-reset-at=/);
  assert.equal(webview.formatStatusBarText([bot]), '');

  const stale = webview.renderLimitsSection([{
    ...bot,
    status: 'unavailable',
    windows: [{ ...weekly, stale: true, resetText: null, detail: 'Last reported: 15.38% used' }],
  }]);
  assert.match(stale, /Last reported: 15.38% used/);
  assert.doesNotMatch(stale, /role="progressbar"/);
});

test('Copilot renders known quotas and preserves unlimited and unknown without meters', () => {
  const copilot = { provider: 'copilot', label: 'GitHub Copilot', status: 'ok', windows: [
    { label: 'Chat', usedPercent: 2.1 },
    { label: 'Completions', usedPercent: null, detail: 'Unlimited' },
    { label: 'Premium interactions', usedPercent: null, detail: 'Usage unavailable' },
    { label: 'Weekly', usedPercent: null, stale: true },
  ] };
  const html = webview.renderLimitsSection([copilot]);
  assert.match(html, /GitHub Copilot/);
  assert.match(html, /aria-label="Chat" aria-valuenow="2.1"/);
  assert.match(html, /Unlimited/);
  assert.match(html, /Usage unavailable/);
  assert.match(html, /Weekly<span class="badge badge-stale">Stale/);
  assert.equal((html.match(/role="progressbar"/g) || []).length, 1);
  assert.doesNotMatch(webview.formatStatusBarTooltip([copilot]), /Completions 0%/);
  assert.match(webview.formatStatusBarTooltip([copilot]), /Weekly \(stale\)/);
});

test('Grok Bot and Grok Build stay as separate entries in one card', () => {
  const html = webview.renderLimitsSection([
    {
      provider: 'grok', label: 'Grok', status: 'ok', plan: 'Free',
      windows: [{ id: 'primary', label: 'Usage', usedPercent: 58, resetAt: '2027-01-08T23:13:39.000Z' }],
    },
    {
      provider: 'grok-bot', label: 'Grok Bot', status: 'ok', plan: 'SuperGrok',
      windows: [{ id: 'weekly', label: 'Weekly usage', usedPercent: 15.38, resetText: 'on Jan 7 (in 7 days)' }],
    },
  ]);
  assert.match(html, /<h2 class="card-title">Grok<\/h2>/);
  assert.match(html, /data-provider="grok-bot"/);
  assert.match(html, /data-provider="grok"/);
  assert.match(html, /Grok Bot/);
  assert.match(html, /Grok Build/);
  assert.match(html, /SuperGrok/);
  assert.match(html, /Free/);
  assert.match(html, /aria-label="Usage" aria-valuenow="58"/);
  assert.match(html, /aria-label="Weekly usage" aria-valuenow="15.38"/);
  assert.equal((html.match(/<article /g) || []).length, 1);
  assert.equal((html.match(/role="progressbar"/g) || []).length, 2);
  assert.doesNotMatch(html, /Grok Bot\/Build/);
  assert.doesNotMatch(html, /<span class="win-label">Usage/);
  assert.doesNotMatch(html, /<span class="win-label">Weekly usage/);
});

test('Grok card puts one plan badge at the top when only one plan shows or the plans match', () => {
  const onlyBuild = webview.renderLimitsSection([
    {
      provider: 'grok-bot', label: 'Grok Bot', status: 'unavailable',
      windows: [], error: 'Sign in to Grok Bot to read usage',
    },
    {
      provider: 'grok', label: 'Grok', status: 'ok', plan: 'Premium',
      windows: [{ id: 'weekly', label: 'Usage', usedPercent: 23.4, resetAt: '2027-01-06T04:47:53.298Z' }],
    },
  ]);
  assert.match(onlyBuild, /<h2 class="card-title">Grok<\/h2>\s*<div class="card-badges"><span class="badge badge-plan">Premium<\/span><\/div>/);
  assert.equal((onlyBuild.match(/badge-plan/g) || []).length, 1);

  const unified = webview.renderLimitsSection([
    {
      provider: 'grok', label: 'Grok', status: 'ok', plan: 'Premium',
      windows: [{ id: 'weekly', label: 'Usage', usedPercent: 23.4 }],
    },
    {
      provider: 'grok-bot', label: 'Grok Bot', status: 'ok', plan: 'premium',
      windows: [{ id: 'weekly', label: 'Weekly usage', usedPercent: 23.4 }],
    },
  ]);
  assert.match(unified, /<h2 class="card-title">Grok<\/h2>\s*<div class="card-badges"><span class="badge badge-plan">premium<\/span><\/div>/);
  assert.equal((unified.match(/badge-plan/g) || []).length, 1);
  assert.match(unified, /<h3 class="grok-entry-title">Grok Bot \+ Build<\/h3>\s*<span class="win-pct level-ok">23\.4%<\/span>/);
  assert.equal((unified.match(/grok-entry-title/g) || []).length, 1);
  assert.doesNotMatch(unified, /<h3 class="grok-entry-title">Grok Bot<\/h3>/);
  assert.doesNotMatch(unified, /<h3 class="grok-entry-title">Grok Build<\/h3>/);
  assert.doesNotMatch(unified, /<div class="win-header">/);

  const aligned = webview.renderLimitsSection([
    {
      provider: 'grok', label: 'Grok', status: 'ok', plan: 'Premium',
      windows: [{ id: 'weekly', label: 'Usage', usedPercent: 25.1, resetAt: '2027-01-06T04:47:53.298Z' }],
    },
    {
      provider: 'grok-bot', label: 'Grok Bot', status: 'ok', plan: 'Premium',
      windows: [{ id: 'weekly', label: 'Weekly usage', usedPercent: 23.4, resetAt: '2027-01-06T04:47:53.298Z' }],
    },
  ]);
  assert.match(aligned, /<h3 class="grok-entry-title">Grok Bot<\/h3>\s*<span class="win-pct level-ok">23\.4%<\/span>/);
  assert.match(aligned, /<h3 class="grok-entry-title">Grok Build<\/h3>\s*<span class="win-pct level-ok">25\.1%<\/span>/);
  assert.doesNotMatch(aligned, /Grok Bot \+ Build/);

  const split = webview.renderLimitsSection([
    {
      provider: 'grok', label: 'Grok', status: 'ok', plan: 'Free',
      windows: [{ id: 'primary', label: 'Usage', usedPercent: 58 }],
    },
    {
      provider: 'grok-bot', label: 'Grok Bot', status: 'ok', plan: 'SuperGrok',
      windows: [{ id: 'weekly', label: 'Weekly usage', usedPercent: 15.38 }],
    },
  ]);
  assert.doesNotMatch(split, /<h2 class="card-title">Grok<\/h2>\s*<div class="card-badges">/);
  assert.match(split, /<h3 class="grok-entry-title">Grok Bot<\/h3>\s*<div class="card-badges"><span class="badge badge-plan">SuperGrok<\/span><\/div>/);
  assert.match(split, /<h3 class="grok-entry-title">Grok Build<\/h3>\s*<div class="card-badges"><span class="badge badge-plan">Free<\/span><\/div>/);
});

test('Grok Build fallback fills the Build entry without replacing the Bot entry', () => {
  const html = webview.renderLimitsSection([{
    provider: 'grok-bot', label: 'Grok Bot', status: 'unavailable', plan: 'Old Bot plan',
    error: 'Bot unavailable', sourceAgeSec: 60,
    windows: [{ label: 'Old Bot quota', stale: true, usedPercent: 0 }],
    grokBuildFallback: { plan: 'Premium Active', usedPercent: 0, resetText: 'Weekly usage resets on Jan 7' },
  }]);
  assert.match(html, /<h2 class="card-title">Grok<\/h2>/);
  assert.match(html, /Bot unavailable/);
  assert.match(html, /Old Bot plan/);
  assert.match(html, /Premium Active/);
  assert.match(html, /aria-label="Weekly usage" aria-valuenow="0"/);
  assert.match(html, /Weekly usage resets on Jan 7/);
  assert.equal((html.match(/role="progressbar"/g) || []).length, 1);
  assert.doesNotMatch(html, /Grok Bot\/Build|Shared pool unverified|Grok Build desktop/);
});

test('Grok card collapses to one Grok Bot + Build entry when the meters are synced', () => {
  const resetAt = '2027-01-06T04:47:53.298Z';
  const html = webview.renderLimitsSection([
    {
      provider: 'grok', label: 'Grok', status: 'ok', plan: 'Premium',
      windows: [{ id: 'weekly', label: 'Usage', usedPercent: 27.54, resetAt }],
    },
    {
      provider: 'grok-bot', label: 'Grok Bot', status: 'ok', plan: 'Premium',
      windows: [{ id: 'weekly', label: 'Weekly usage', usedPercent: 27.46, resetAt }],
    },
  ]);
  assert.match(html, /<h2 class="card-title">Grok<\/h2>\s*<div class="card-badges"><span class="badge badge-plan">Premium<\/span><\/div>/);
  assert.match(html, /<h3 class="grok-entry-title">Grok Bot \+ Build<\/h3>\s*<span class="win-pct level-ok">27\.5%<\/span>/);
  assert.equal((html.match(/role="progressbar"/g) || []).length, 1);
  assert.equal((html.match(/grok-entry-title/g) || []).length, 1);
  assert.match(html, /data-reset-at="2027-01-06T04:47:53.298Z"/);

  const splitReset = webview.renderLimitsSection([
    {
      provider: 'grok', label: 'Grok', status: 'ok', plan: 'Premium',
      windows: [{ id: 'weekly', label: 'Usage', usedPercent: 27.5, resetAt: '2027-01-07T04:47:53.298Z' }],
    },
    {
      provider: 'grok-bot', label: 'Grok Bot', status: 'ok', plan: 'Premium',
      windows: [{ id: 'weekly', label: 'Weekly usage', usedPercent: 27.5, resetAt }],
    },
  ]);
  assert.match(splitReset, /<h3 class="grok-entry-title">Grok Bot<\/h3>/);
  assert.match(splitReset, /<h3 class="grok-entry-title">Grok Build<\/h3>/);
  assert.doesNotMatch(splitReset, /Grok Bot \+ Build/);
});

function sampleLimits() {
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
          usedPercent: 69,
          resetText: '5:30pm (America/Toronto)',
          resetAt: null,
          stale: false,
          detail: null,
        },
        {
          id: 'weekly',
          label: 'Weekly',
          usedPercent: 80,
          resetText: 'Dec 28, 9am',
          resetAt: null,
          stale: false,
          detail: 'day 4 of 7',
        },
      ],
      error: null,
    },
    {
      provider: 'codex',
      label: 'OpenAI Codex',
      status: 'ok',
      plan: 'pro',
      fetchedAt: '2026-12-23T20:00:00.000Z',
      sourceAgeSec: 185,
      windows: [
        {
          id: 'primary',
          label: 'Primary (5h)',
          usedPercent: 57,
          resetText: '2026-12-23T22:00:00.000Z',
          resetAt: '2026-12-23T22:00:00.000Z',
          stale: false,
          detail: null,
        },
        {
          id: 'secondary',
          label: 'Secondary (Weekly)',
          usedPercent: 99,
          resetText: '2026-12-20T12:00:00.000Z',
          resetAt: '2026-12-20T12:00:00.000Z',
          stale: true,
          detail: null,
        },
      ],
      error: null,
    },
    {
      provider: 'antigravity',
      label: 'Antigravity',
      status: 'ok',
      plan: null,
      fetchedAt: '2026-12-23T20:00:00.000Z',
      sourceAgeSec: null,
      windows: [
        {
          id: 'gemini-5h',
          label: 'Gemini 5h',
          usedPercent: 14,
          resetText: null,
          resetAt: null,
          stale: false,
          detail: null,
        },
      ],
      error: null,
    },
    {
      provider: 'grok',
      label: 'Grok',
      status: 'ok',
      plan: 'Heavy',
      fetchedAt: '2026-12-23T20:00:00.000Z',
      sourceAgeSec: null,
      windows: [
        {
          id: 'primary',
          label: 'Usage',
          usedPercent: 92,
          resetText: '2026-12-24T01:00:00.000Z',
          resetAt: '2026-12-24T01:00:00.000Z',
          stale: false,
          detail: 'Partial failure reported',
        },
      ],
      error: null,
    },
  ];
}

function sampleTokens() {
  const windowData = {
    providers: [
      {
        provider: 'claude',
        label: 'Claude Code',
        status: 'ok',
        note: null,
        totals: {
          inputTokens: 1000,
          cacheReadTokens: 2000,
          cacheWriteTokens: 500,
          outputTokens: 400,
          totalTokens: 3900,
          costUsd: 0.12,
          hasUnpriced: true,
        },
        byModel: [
          {
            model: 'claude-sonnet-5-6',
            inputTokens: 1000,
            cacheReadTokens: 2000,
            cacheWriteTokens: 500,
            outputTokens: 400,
            totalTokens: 3900,
            costUsd: 0.12,
            hasUnpriced: false,
          },
          {
            model: 'claude-mystery-99',
            inputTokens: 100,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 50,
            totalTokens: 150,
            costUsd: null,
            hasUnpriced: true,
          },
        ],
        error: null,
      },
      {
        provider: 'antigravity',
        label: 'Antigravity',
        status: 'unavailable',
        note: 'No token data available',
        totals: {
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: null,
          hasUnpriced: false,
        },
        byModel: [],
        error: null,
      },
    ],
    totals: {
      inputTokens: 1100,
      cacheReadTokens: 2000,
      cacheWriteTokens: 500,
      outputTokens: 450,
      totalTokens: 4050,
      costUsd: 0.12,
      hasUnpriced: true,
    },
  };

  return {
    generatedAt: '2026-12-23T20:00:00.000Z',
    cacheRateAssumptions: { read: 0.1, write: 1.25 },
    windows: {
      today: windowData,
      last7d: windowData,
    },
  };
}

test('escapeHtml escapes all HTML special characters', () => {
  assert.equal(
    webview.escapeHtml(`<script attr="x">'&</script>`),
    '&lt;script attr=&quot;x&quot;&gt;&#39;&amp;&lt;/script&gt;'
  );
});

test('getBarLevel applies 75% and 90% thresholds', () => {
  assert.equal(webview.getBarLevel(0), 'ok');
  assert.equal(webview.getBarLevel(74.9), 'ok');
  assert.equal(webview.getBarLevel(75), 'warn');
  assert.equal(webview.getBarLevel(89.9), 'warn');
  assert.equal(webview.getBarLevel(90), 'crit');
  assert.equal(webview.getBarLevel(100), 'crit');
  assert.equal(webview.getBarLevel(150), 'crit');
  assert.equal(webview.getBarLevel(-5), 'ok');
});

test('formatStatusBarText shows highest used percent per tool and handles unavailable', () => {
  const limits = sampleLimits();
  assert.equal(
    webview.formatStatusBarText(limits),
    'Claude 80% \u00b7 Codex 57% \u00b7 AG 14% \u00b7 Grok 92%'
  );

  const withError = sampleLimits();
  withError[3] = {
    ...withError[3],
    status: 'error',
    windows: [],
    error: 'Grok CLI failed',
  };
  assert.equal(
    webview.formatStatusBarText(withError),
    'Claude 80% \u00b7 Codex 57% \u00b7 AG 14% \u00b7 Grok \u2014'
  );
});

test('formatStatusBarTooltip includes statuses, ages, and error notes', () => {
  const limits = sampleLimits();
  limits[3] = {
    ...limits[3],
    status: 'error',
    windows: [],
    error: 'Grok CLI not found',
  };
  const tip = webview.formatStatusBarTooltip(limits, '2026-12-23T20:00:00.000Z');
  assert.match(tip, /OpenAI Codex:.*\[3m ago\]/);
  assert.match(tip, /Grok Build: Grok CLI not found/);
  assert.match(tip, /stale/);
});

test('buildWebviewHtml enforces nonce CSP, no remote resources, and no inline styles', () => {
  const nonce = 'testNonce123';
  const html = webview.buildWebviewHtml({
    nonce,
    limits: sampleLimits(),
    tokens: sampleTokens(),
    limitsUpdatedAt: '2026-12-23T20:00:00.000Z',
  });

  assert.match(
    html,
    /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-testNonce123'; script-src 'nonce-testNonce123';">/
  );
  assert.doesNotMatch(html, /unsafe-inline/i);
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.doesNotMatch(html, /\sstyle="/i);
  assert.match(html, /<style nonce="testNonce123">/);
  assert.match(html, /<script nonce="testNonce123">/);
});

test('plan limits appear before collapsed tokens details and support open state', () => {
  const closedHtml = webview.buildWebviewHtml({
    nonce: 'abc',
    limits: sampleLimits(),
    tokens: sampleTokens(),
  });

  const limitsPos = closedHtml.indexOf('id="limits-root"');
  const detailsPos = closedHtml.indexOf('id="tokens-details"');
  assert.ok(limitsPos > -1 && detailsPos > -1 && limitsPos < detailsPos);
  assert.match(closedHtml, /<details id="tokens-details" class="tokens-details">/);

  const openHtml = webview.buildWebviewHtml({
    nonce: 'abc',
    limits: sampleLimits(),
    tokens: sampleTokens(),
    tokensOpen: true,
  });
  assert.match(openHtml, /<details id="tokens-details" class="tokens-details" open>/);
});

test('limits rendering handles resetText fallback, stale 0%, age hint, bars, and errors', () => {
  const limits = sampleLimits();
  limits.push({
    provider: 'broken',
    label: 'Broken Tool',
    status: 'error',
    plan: null,
    fetchedAt: '2026-12-23T20:00:00.000Z',
    sourceAgeSec: null,
    windows: [],
    error: 'CLI timed out',
  });

  const html = webview.renderLimitsSection(limits);
  assert.match(html, /5:30pm \(America\/Toronto\)/);
  assert.match(html, /day 4 of 7/);
  assert.match(html, /Data 3m ago/);
  assert.match(html, /Stale/);
  assert.match(html, /data-percent="0"/);
  assert.match(html, /bar-ok/);
  assert.match(html, /bar-warn/);
  assert.match(html, /bar-crit/);
  assert.match(html, /data-reset-at="2026-12-23T22:00:00\.000Z"/);
  assert.match(html, /CLI timed out/);
  assert.match(html, /Partial failure reported/);
});

test('tokens rendering shows Today/Last 7 days, blank unpriced cost, assumption note, and Antigravity note', () => {
  const html = webview.renderTokensSection(sampleTokens());
  assert.match(html, /Today/);
  assert.match(html, /Last 7 days/);
  assert.match(html, /API list-price estimates/);
  assert.match(html, /0\.1/);
  assert.match(html, /1\.25/);
  assert.match(html, /No token data available/);
  assert.match(html, /claude-sonnet-5-6/);
  assert.match(html, /\$0\.12/);
  // Unpriced model has an empty cost cell.
  assert.match(
    html,
    /claude-mystery-99[\s\S]*?<span class="token-cost"><\/span>/
  );
  assert.doesNotMatch(html, /NaN|\$null/);
});

test('escapes XSS payloads in every dynamic field', () => {
  const xss = '<img src=x onerror=alert(1)>';
  const limits = [
    {
      provider: 'claude',
      label: xss,
      status: 'error',
      plan: xss,
      fetchedAt: '2026-12-23T20:00:00.000Z',
      sourceAgeSec: 10,
      windows: [
        {
          id: 'w1',
          label: xss,
          usedPercent: 50,
          resetText: xss,
          resetAt: null,
          stale: false,
          detail: xss,
        },
      ],
      error: xss,
    },
  ];
  const tokens = {
    generatedAt: '2026-12-23T20:00:00.000Z',
    cacheRateAssumptions: { read: 0.1, write: 1.25 },
    windows: {
      today: {
        providers: [
          {
            provider: 'claude',
            label: xss,
            status: 'ok',
            note: xss,
            totals: {
              inputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              costUsd: null,
              hasUnpriced: true,
            },
            byModel: [
              {
                model: xss,
                inputTokens: 10,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 5,
                totalTokens: 15,
                costUsd: null,
                hasUnpriced: true,
              },
            ],
            error: null,
          },
        ],
        totals: {
          inputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 5,
          totalTokens: 15,
          costUsd: null,
          hasUnpriced: true,
        },
      },
      last7d: { providers: [], totals: null },
    },
  };

  const html = webview.buildWebviewHtml({
    nonce: '" onclick="evil()',
    limits,
    tokens,
  });

  assert.doesNotMatch(html, /<img src=x/i);
  assert.doesNotMatch(html, /" onclick="evil\(\)/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('refresh interval is clamped to 1..1440 minutes (non-finite -> 5) and declared in package.json', () => {
  const Module = require('node:module');
  const pkg = require('../package.json');
  const prop = pkg.contributes.configuration.properties['agentUsageWidget.refreshIntervalMinutes'];
  assert.equal(prop.minimum, 1);
  assert.equal(prop.maximum, 1440);

  const origLoad = Module._load;
  let configuredValue = 5;
  const fakeVscode = {
    workspace: {
      getConfiguration: () => ({
        get: (_key, defaultValue) => (configuredValue === undefined ? defaultValue : configuredValue),
      }),
    },
  };
  const extPath = require.resolve('../extension');
  delete require.cache[extPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') {
      return fakeVscode;
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const ext = require('../extension');
    configuredValue = 0;
    assert.equal(ext.getRefreshIntervalMs(), 60 * 1000);
    configuredValue = -15;
    assert.equal(ext.getRefreshIntervalMs(), 60 * 1000);
    configuredValue = 2000;
    assert.equal(ext.getRefreshIntervalMs(), 1440 * 60 * 1000);
    configuredValue = 1440;
    assert.equal(ext.getRefreshIntervalMs(), 1440 * 60 * 1000);
    configuredValue = 30;
    assert.equal(ext.getRefreshIntervalMs(), 30 * 60 * 1000);
    configuredValue = NaN;
    assert.equal(ext.getRefreshIntervalMs(), 5 * 60 * 1000);
    configuredValue = Infinity;
    assert.equal(ext.getRefreshIntervalMs(), 5 * 60 * 1000);
    configuredValue = -Infinity;
    assert.equal(ext.getRefreshIntervalMs(), 5 * 60 * 1000);
    configuredValue = 'not-a-number';
    assert.equal(ext.getRefreshIntervalMs(), 5 * 60 * 1000);
  } finally {
    Module._load = origLoad;
    delete require.cache[extPath];
  }
});

test('manual refresh queues one Grok Bot activation after a failed startup refresh', async (t) => {
  const Module = require('node:module');
  const extPath = require.resolve('../extension');
  const disposable = { dispose() {} };
  const calls = [];
  const commands = new Map();
  const bot = { provider: 'grok-bot', status: 'unavailable', windows: [] };
  let finishStartup;
  let finishManual;
  const startup = new Promise((resolve) => { finishStartup = resolve; });
  const manual = new Promise((resolve) => { finishManual = resolve; });
  const fakeVscode = {
    StatusBarAlignment: { Left: 1 },
    window: {
      createStatusBarItem: () => ({ ...disposable, show() {} }),
      registerWebviewViewProvider: () => disposable,
    },
    commands: {
      registerCommand(name, handler) {
        commands.set(name, handler);
        return disposable;
      },
    },
    workspace: {
      getConfiguration: () => ({ get: (_key, fallback) => fallback }),
      onDidChangeConfiguration: () => disposable,
    },
  };
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (request, parent, isMain) {
    if (request === 'vscode') return fakeVscode;
    if (parent?.filename === extPath) {
      if (request === './src/limits') {
        return {
          getAllLimits(options) {
            calls.push(options.grokBotInteractive);
            return calls.length === 1 ? startup : manual;
          },
        };
      }
      if (request === './src/tokens') return { getTokenUsage: async () => null };
      if (request === './src/snapshot') return { writeSnapshot: async () => {} };
    }
    return originalLoad.call(this, request, parent, isMain);
  });
  const context = { subscriptions: [] };
  t.after(() => {
    for (const subscription of context.subscriptions) subscription.dispose();
    delete require.cache[extPath];
  });
  require('../extension').activate(context);
  const refresh = commands.get('agentUsageWidget.refresh');
  refresh();
  refresh();
  assert.deepEqual(calls, [false]);
  finishStartup([bot]);
  await startup;
  assert.deepEqual(calls, [false, true]);

  refresh();
  finishManual([bot]);
  await manual;
  assert.deepEqual(calls, [false, true]);
});

test('tokens totals show unavailable when no reader succeeded and incomplete when some failed', () => {
  const zeroTotals = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: null,
    hasUnpriced: false,
  };
  const makeTokens = (providers, totals) => ({
    generatedAt: '2026-12-23T20:00:00.000Z',
    cacheRateAssumptions: { read: 0.1, write: 1.25 },
    windows: {
      today: { providers, totals },
      last7d: { providers, totals },
    },
  });

  // No reader succeeded -> unavailable, not 0.
  const noneOk = makeTokens(
    [
      { provider: 'claude', label: 'Claude Code', status: 'error', note: null, totals: zeroTotals, byModel: [], error: 'boom' },
      { provider: 'codex', label: 'OpenAI Codex', status: 'unavailable', note: null, totals: zeroTotals, byModel: [], error: null },
      { provider: 'antigravity', label: 'Antigravity', status: 'unavailable', note: 'No token data available', totals: zeroTotals, byModel: [], error: null },
    ],
    zeroTotals
  );
  assert.equal(webview.formatTokensSummaryMeta(noneOk, false), 'Today: unavailable');
  const noneOkHtml = webview.renderTokensSection(noneOk);
  assert.match(noneOkHtml, /Total \(unavailable\)/);
  assert.match(noneOkHtml, /<span class="token-num">\u2014<\/span>/);
  assert.doesNotMatch(noneOkHtml, /token-window-total[\s\S]*?<span class="token-num">0<\/span>/);

  // Some succeeded and a non-Antigravity reader failed -> incomplete.
  const partialOk = makeTokens(
    [
      {
        provider: 'claude',
        label: 'Claude Code',
        status: 'ok',
        note: null,
        totals: { ...zeroTotals, inputTokens: 1000, totalTokens: 1000, costUsd: 0.5 },
        byModel: [],
        error: null,
      },
      { provider: 'codex', label: 'OpenAI Codex', status: 'error', note: null, totals: zeroTotals, byModel: [], error: 'failed' },
      { provider: 'antigravity', label: 'Antigravity', status: 'unavailable', note: 'No token data available', totals: zeroTotals, byModel: [], error: null },
    ],
    { ...zeroTotals, inputTokens: 1000, totalTokens: 1000, costUsd: 0.5 }
  );
  assert.equal(webview.formatTokensSummaryMeta(partialOk, false), 'Today: 1k \u00b7 $0.50 (incomplete)');
  const partialHtml = webview.renderTokensSection(partialOk);
  assert.match(partialHtml, /Total \(incomplete\)/);

  // Expected Antigravity unavailable does NOT make totals incomplete.
  const completeWithAg = sampleTokens();
  assert.equal(
    webview.formatTokensSummaryMeta(completeWithAg, false),
    `Today: ${webview.formatTokens(4050)} \u00b7 $0.12*`
  );
  const completeHtml = webview.renderTokensSection(completeWithAg);
  assert.match(completeHtml, /<span class="token-name">Total<\/span>/);
  assert.doesNotMatch(completeHtml, /incomplete|unavailable/);

  // Antigravity error DOES make totals incomplete.
  const agError = makeTokens(
    [
      {
        provider: 'claude',
        label: 'Claude Code',
        status: 'ok',
        note: null,
        totals: { ...zeroTotals, inputTokens: 500, totalTokens: 500, costUsd: 0.25 },
        byModel: [],
        error: null,
      },
      { provider: 'antigravity', label: 'Antigravity', status: 'error', note: null, totals: zeroTotals, byModel: [], error: 'unexpected' },
    ],
    { ...zeroTotals, inputTokens: 500, totalTokens: 500, costUsd: 0.25 }
  );
  assert.equal(webview.formatTokensSummaryMeta(agError, false), 'Today: 500 \u00b7 $0.25 (incomplete)');
});
