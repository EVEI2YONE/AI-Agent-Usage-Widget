'use strict';

const SHORT_LABELS = Object.freeze({
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'AG',
  grok: 'Grok',
});

const DEFAULT_ORDER = ['claude', 'codex', 'antigravity', 'grok'];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clampPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return 0;
  }
  return Math.min(100, Math.max(0, num));
}

function getBarLevel(percent) {
  const pct = clampPercent(percent);
  if (pct >= 90) {
    return 'crit';
  }
  if (pct >= 75) {
    return 'warn';
  }
  return 'ok';
}

function formatPercent(percent) {
  const pct = clampPercent(percent);
  const rounded = Math.round(pct * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

function formatAge(sourceAgeSec) {
  if (typeof sourceAgeSec !== 'number' || !Number.isFinite(sourceAgeSec) || sourceAgeSec < 0) {
    return null;
  }
  const sec = Math.floor(sourceAgeSec);
  if (sec < 60) {
    return sec <= 1 ? 'just now' : `${sec}s ago`;
  }
  const min = Math.floor(sec / 60);
  if (min < 60) {
    return `${min}m ago`;
  }
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  if (hr < 24) {
    return remMin > 0 ? `${hr}h ${remMin}m ago` : `${hr}h ago`;
  }
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

function formatLocalTime(isoOrDate) {
  if (isoOrDate === null || isoOrDate === undefined || isoOrDate === '') {
    return null;
  }
  const ms = isoOrDate instanceof Date ? isoOrDate.getTime() : Date.parse(String(isoOrDate));
  if (!Number.isFinite(ms)) {
    return null;
  }
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() <= 1970) {
    return null;
  }
  try {
    return date.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return date.toLocaleString();
  }
}

function formatReset(win) {
  if (!win || typeof win !== 'object') {
    return { text: null, iso: null };
  }
  if (win.resetAt) {
    const local = formatLocalTime(win.resetAt);
    if (local) {
      return { text: local, iso: String(win.resetAt) };
    }
  }
  if (typeof win.resetText === 'string' && win.resetText.trim()) {
    return { text: win.resetText.trim(), iso: null };
  }
  return { text: null, iso: null };
}

function formatTokens(count) {
  const num = Number(count);
  if (!Number.isFinite(num) || num <= 0) {
    return '0';
  }
  if (num >= 1000000) {
    const m = num / 1000000;
    return `${m >= 10 ? Math.round(m) : Number(m.toFixed(1))}M`;
  }
  if (num >= 1000) {
    const k = num / 1000;
    return `${k >= 10 ? Math.round(k) : Number(k.toFixed(1))}k`;
  }
  return String(Math.round(num));
}

function formatCost(costUsd) {
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd < 0) {
    return '';
  }
  if (costUsd > 0 && costUsd < 0.01) {
    return `$${costUsd.toFixed(4)}`;
  }
  return `$${costUsd.toFixed(2)}`;
}

function getWindowUsedPercent(win) {
  if (!win || typeof win !== 'object') {
    return 0;
  }
  return win.stale ? 0 : clampPercent(win.usedPercent);
}

function getHighestPercent(snapshot) {
  if (!snapshot || snapshot.status !== 'ok' || !Array.isArray(snapshot.windows) || snapshot.windows.length === 0) {
    return null;
  }
  let max = 0;
  for (const win of snapshot.windows) {
    const pct = getWindowUsedPercent(win);
    if (pct > max) {
      max = pct;
    }
  }
  return max;
}

function formatStatusBarText(limits) {
  if (!Array.isArray(limits) || limits.length === 0) {
    return 'Agent Usage';
  }
  const byProvider = new Map();
  for (const item of limits) {
    if (item && item.provider && item.provider !== 'grok-bot' && item.provider !== 'copilot') {
      byProvider.set(item.provider, item);
    }
  }

  const ordered = [];
  for (const id of DEFAULT_ORDER) {
    if (byProvider.has(id)) {
      ordered.push(byProvider.get(id));
      byProvider.delete(id);
    }
  }
  for (const item of byProvider.values()) {
    ordered.push(item);
  }

  const parts = ordered.map((snap) => {
    const shortName = SHORT_LABELS[snap.provider] || snap.label || snap.provider;
    const highest = getHighestPercent(snap);
    if (highest === null) {
      return `${shortName} \u2014`;
    }
    return `${shortName} ${Math.round(highest)}%`;
  });

  return parts.join(' \u00b7 ');
}

function formatStatusBarTooltip(limits, lastUpdated) {
  const lines = ['Agent Usage'];
  if (Array.isArray(limits) && limits.length > 0) {
    for (const snap of limits) {
      if (!snap) {
        continue;
      }
      const name = snap.provider === 'grok'
        ? 'Grok Build'
        : (snap.label || SHORT_LABELS[snap.provider] || snap.provider || 'Unknown');
      if (snap.status !== 'ok') {
        const reason = snap.error || snap.status || 'unavailable';
        lines.push(`${name}: ${reason}`);
        continue;
      }
      const age = formatAge(snap.sourceAgeSec);
      const winSummary = Array.isArray(snap.windows) && snap.windows.length > 0
        ? snap.windows
            .map((w) => {
              if (w.usedPercent === null) return `${w.label || w.id} (${w.detail || (w.stale ? 'stale' : 'unknown')})`;
              const pct = formatPercent(getWindowUsedPercent(w));
              return `${w.label || w.id} ${pct}${w.stale ? ' (stale)' : ''}`;
            })
            .join(', ')
        : 'no windows';
      lines.push(`${name}: ${winSummary}${age ? ` [${age}]` : ''}`);
    }
  } else {
    lines.push('Loading limits...');
  }
  const updated = formatLocalTime(lastUpdated);
  if (updated) {
    lines.push(`Updated: ${updated}`);
  }
  lines.push('Click to focus panel');
  return lines.join('\n');
}

function windowShowsMeter(win, hideStaleMeter = false) {
  return win?.usedPercent !== null && !(hideStaleMeter && win && win.stale);
}

function renderWindowPercent(win) {
  const pct = getWindowUsedPercent(win);
  return `<span class="win-pct level-${escapeHtml(getBarLevel(pct))}">${escapeHtml(formatPercent(pct))}</span>`;
}

function renderWindowRow(win, hideStaleMeter = false, hideLabel = false, hideHeader = false) {
  const pct = getWindowUsedPercent(win);
  const pctAttr = String(Math.round(pct * 100) / 100);
  const level = getBarLevel(pct);
  const reset = formatReset(win);
  const label = win && (win.label || win.id) ? String(win.label || win.id) : 'Window';
  const detail = win && typeof win.detail === 'string' && win.detail.trim() ? win.detail.trim() : null;
  const staleBadge = win && win.stale ? '<span class="badge badge-stale">Stale</span>' : '';
  const showMeter = windowShowsMeter(win, hideStaleMeter);
  const labelHtml = hideLabel
    ? (staleBadge ? `    <span class="win-label">${staleBadge}</span>` : '')
    : `    <span class="win-label">${escapeHtml(label)}${staleBadge}</span>`;

  const metaParts = [];
  if (detail) {
    metaParts.push(`<span class="win-detail">${escapeHtml(detail)}</span>`);
  }
  if (reset.text) {
    const resetAttr = reset.iso ? ` data-reset-at="${escapeHtml(reset.iso)}"` : '';
    metaParts.push(
      `<span class="win-reset">Resets <span class="reset-value"${resetAttr}>${escapeHtml(reset.text)}</span></span>`
    );
  }

  return [
    '<div class="limit-window">',
    hideHeader ? '' : '  <div class="win-header">',
    hideHeader ? '' : labelHtml,
    hideHeader || !showMeter ? '' : `    ${renderWindowPercent(win)}`,
    hideHeader ? '' : '  </div>',
    showMeter ? `  <div class="bar-track" role="progressbar" aria-label="${escapeHtml(label)}" aria-valuenow="${escapeHtml(pctAttr)}" aria-valuemin="0" aria-valuemax="100">
    <div class="bar-fill bar-${escapeHtml(level)}" data-percent="${escapeHtml(pctAttr)}"></div>
  </div>` : '',
    metaParts.length > 0 ? `  <div class="win-meta">${metaParts.join('')}</div>` : '',
    '</div>',
  ]
    .filter(Boolean)
    .join('\n');
}

function snapshotStatus(snap) {
  return snap && snap.status ? String(snap.status) : 'unavailable';
}

function snapshotPlan(snap) {
  return snap && typeof snap.plan === 'string' && snap.plan.trim() ? snap.plan.trim() : null;
}

function snapshotWindows(snap) {
  return snap && Array.isArray(snap.windows) ? snap.windows : [];
}

function hasFreshWindow(snap) {
  return snapshotStatus(snap) === 'ok' && snapshotWindows(snap).some((win) => win && !win.stale);
}

function renderStatusBadges(snap, omitPlan = false) {
  const status = snapshotStatus(snap);
  const plan = snapshotPlan(snap);
  const age = snap ? formatAge(snap.sourceAgeSec) : null;
  const hasStaleWindow = snapshotWindows(snap).some((win) => win && win.stale);
  const badges = [];
  if (plan && !omitPlan) {
    badges.push(`<span class="badge badge-plan">${escapeHtml(plan)}</span>`);
  }
  if (age) {
    badges.push(`<span class="badge badge-age">Data ${escapeHtml(age)}</span>`);
  }
  if (hasStaleWindow && status === 'ok') {
    badges.push('<span class="badge badge-stale">Stale</span>');
  }
  if (status !== 'ok') {
    badges.push(`<span class="badge badge-status status-${escapeHtml(status)}">${escapeHtml(status)}</span>`);
  }
  return badges;
}

function renderProviderBody(snap, hideStaleMeter = false, hideLabel = false, hideHeader = false) {
  const status = snapshotStatus(snap);
  const windows = snapshotWindows(snap);
  const bodyParts = [];
  if (windows.length > 0) {
    bodyParts.push(windows.map((win) => renderWindowRow(win, hideStaleMeter, hideLabel, hideHeader)).join('\n'));
  } else if (status === 'ok') {
    bodyParts.push('<div class="muted small">No active limit windows.</div>');
  }

  if (snap && snap.error) {
    bodyParts.push(`<div class="provider-error">${escapeHtml(snap.error)}</div>`);
  } else if (status !== 'ok') {
    bodyParts.push(`<div class="provider-error">${escapeHtml(status === 'unavailable' ? 'Unavailable' : 'Error loading limits')}</div>`);
  }
  return bodyParts;
}

function renderProviderCard(snap) {
  const label = snap && (snap.label || SHORT_LABELS[snap.provider] || snap.provider)
    ? String(snap.label || SHORT_LABELS[snap.provider] || snap.provider)
    : 'Provider';
  const status = snapshotStatus(snap);
  const badges = renderStatusBadges(snap);
  const bodyParts = renderProviderBody(snap);

  return [
    `<article class="card status-${escapeHtml(status)}" data-provider="${escapeHtml(snap && snap.provider ? snap.provider : '')}">`,
    '  <div class="card-header">',
    `    <h2 class="card-title">${escapeHtml(label)}</h2>`,
    badges.length > 0 ? `    <div class="card-badges">${badges.join('')}</div>` : '',
    '  </div>',
    `  <div class="card-body">${bodyParts.join('\n')}</div>`,
    '</article>',
  ]
    .filter(Boolean)
    .join('\n');
}

function resolveGrokBuildSnapshot(buildSnap, botSnap) {
  if (hasFreshWindow(buildSnap)) {
    return { ...buildSnap, label: 'Grok Build' };
  }
  const fallback = botSnap && botSnap.grokBuildFallback;
  if (fallback) {
    return {
      provider: 'grok',
      label: 'Grok Build',
      status: 'ok',
      plan: fallback.plan || null,
      sourceAgeSec: null,
      windows: [{
        id: 'weekly',
        label: 'Weekly usage',
        usedPercent: fallback.usedPercent,
        detail: fallback.resetText || null,
      }],
      error: null,
    };
  }
  if (buildSnap) {
    return { ...buildSnap, label: 'Grok Build' };
  }
  return {
    provider: 'grok',
    label: 'Grok Build',
    status: 'unavailable',
    windows: [],
    error: 'Grok Build usage unavailable',
  };
}

function resolveGrokBotSnapshot(botSnap) {
  if (botSnap) {
    return { ...botSnap, label: 'Grok Bot' };
  }
  return {
    provider: 'grok-bot',
    label: 'Grok Bot',
    status: 'unavailable',
    windows: [],
    error: 'Grok Bot usage unavailable',
  };
}

function grokCardPlan(bot, build) {
  const botPlan = snapshotPlan(bot);
  const buildPlan = snapshotPlan(build);
  if (botPlan && buildPlan && botPlan.toLowerCase() !== buildPlan.toLowerCase()) {
    return null;
  }
  return botPlan || buildPlan;
}

function grokEntryPercentWindow(snap, hideStaleMeter = false) {
  const windows = snapshotWindows(snap);
  if (windows.length !== 1 || !windowShowsMeter(windows[0], hideStaleMeter)) {
    return null;
  }
  return windows[0];
}

function grokMetersSynced(bot, build) {
  if (snapshotStatus(bot) !== 'ok' || snapshotStatus(build) !== 'ok') {
    return false;
  }
  const botWin = grokEntryPercentWindow(bot, true);
  const buildWin = grokEntryPercentWindow(build, false);
  if (!botWin || !buildWin) {
    return false;
  }
  if (formatPercent(getWindowUsedPercent(botWin)) !== formatPercent(getWindowUsedPercent(buildWin))) {
    return false;
  }
  const botPlan = snapshotPlan(bot);
  const buildPlan = snapshotPlan(build);
  if (botPlan && buildPlan && botPlan.toLowerCase() !== buildPlan.toLowerCase()) {
    return false;
  }
  const botReset = formatReset(botWin);
  const buildReset = formatReset(buildWin);
  return (botReset.iso || '') === (buildReset.iso || '')
    && (botReset.text || '') === (buildReset.text || '');
}

function renderGrokEntry(title, snap, hideStaleMeter = false, omitPlan = false) {
  const status = snapshotStatus(snap);
  const badges = renderStatusBadges(snap, omitPlan);
  const percentWindow = grokEntryPercentWindow(snap, hideStaleMeter);
  const bodyParts = renderProviderBody(snap, hideStaleMeter, true, Boolean(percentWindow));
  return [
    `<section class="grok-entry status-${escapeHtml(status)}" data-provider="${escapeHtml(snap && snap.provider ? snap.provider : '')}">`,
    '  <div class="grok-entry-header">',
    `    <h3 class="grok-entry-title">${escapeHtml(title)}</h3>`,
    badges.length > 0 ? `    <div class="card-badges">${badges.join('')}</div>` : '',
    percentWindow ? `    ${renderWindowPercent(percentWindow)}` : '',
    '  </div>',
    `  <div class="grok-entry-body">${bodyParts.join('\n')}</div>`,
    '</section>',
  ]
    .filter(Boolean)
    .join('\n');
}

function renderGrokCard(botSnap, buildSnap) {
  const bot = resolveGrokBotSnapshot(botSnap);
  const build = resolveGrokBuildSnapshot(buildSnap, botSnap);
  const botOk = snapshotStatus(bot) === 'ok';
  const buildOk = snapshotStatus(build) === 'ok';
  const status = botOk || buildOk
    ? 'ok'
    : (snapshotStatus(bot) === 'error' || snapshotStatus(build) === 'error' ? 'error' : 'unavailable');
  const cardPlan = grokCardPlan(bot, build);
  const omitPlan = Boolean(cardPlan);
  const synced = grokMetersSynced(bot, build);

  return [
    `<article class="card status-${escapeHtml(status)}" data-provider="grok">`,
    '  <div class="card-header">',
    '    <h2 class="card-title">Grok</h2>',
    cardPlan ? `    <div class="card-badges"><span class="badge badge-plan">${escapeHtml(cardPlan)}</span></div>` : '',
    '  </div>',
    '  <div class="card-body">',
    synced
      ? renderGrokEntry('Grok Bot + Build', bot, true, omitPlan)
      : `${renderGrokEntry('Grok Bot', bot, true, omitPlan)}\n${renderGrokEntry('Grok Build', build, false, omitPlan)}`,
    '  </div>',
    '</article>',
  ]
    .filter(Boolean)
    .join('\n');
}

function renderLimitsSection(limits, options = {}) {
  const isLoading = Boolean(options.loading);
  if (!Array.isArray(limits) || limits.length === 0) {
    return `<div class="empty-state">${escapeHtml(isLoading ? 'Loading plan limits\u2026' : 'No plan limit data yet.')}</div>`;
  }

  const grokSnap = limits.find((item) => item && item.provider === 'grok') || null;
  const botSnap = limits.find((item) => item && item.provider === 'grok-bot') || null;
  const parts = [];
  let grokRendered = false;
  for (const snap of limits) {
    if (snap && (snap.provider === 'grok' || snap.provider === 'grok-bot')) {
      if (!grokRendered) {
        parts.push(renderGrokCard(botSnap, grokSnap));
        grokRendered = true;
      }
      continue;
    }
    parts.push(renderProviderCard(snap));
  }
  return parts.join('\n');
}

function formatTotalCostCell(totals) {
  if (!totals || typeof totals !== 'object') {
    return '';
  }
  const formatted = formatCost(totals.costUsd);
  if (!formatted) {
    return '';
  }
  return totals.hasUnpriced ? `${formatted}*` : formatted;
}

function getTokenWindowCompleteness(windowUsage) {
  const providers = windowUsage && Array.isArray(windowUsage.providers) ? windowUsage.providers : [];
  let hasOk = false;
  let hasMissing = false;
  for (const prov of providers) {
    if (!prov || typeof prov !== 'object') {
      continue;
    }
    const status = prov.status ? String(prov.status) : 'unavailable';
    if (status === 'ok') {
      hasOk = true;
    } else if (!(prov.provider === 'antigravity' && status === 'unavailable')) {
      hasMissing = true;
    }
  }
  if (!hasOk) {
    return 'unavailable';
  }
  return hasMissing ? 'incomplete' : 'complete';
}

function renderTokenWindow(title, windowUsage) {
  if (!windowUsage || !Array.isArray(windowUsage.providers)) {
    return '';
  }

  const providerBlocks = windowUsage.providers.map((prov) => {
    const label = prov && (prov.label || prov.provider) ? String(prov.label || prov.provider) : 'Tool';
    const status = prov && prov.status ? String(prov.status) : 'unavailable';
    const totals = prov && prov.totals ? prov.totals : null;
    const byModel = prov && Array.isArray(prov.byModel) ? prov.byModel : [];
    const totalTokensText = status === 'ok' && totals ? formatTokens(totals.totalTokens) : '';
    const totalCostText = status === 'ok' ? formatTotalCostCell(totals) : '';

    const detailLines = [];
    if (status !== 'ok') {
      const msg = prov.note || prov.error || (status === 'unavailable' ? 'No token data available' : 'Error reading token logs');
      detailLines.push(`<div class="token-note">${escapeHtml(msg)}</div>`);
    } else if (byModel.length === 0) {
      detailLines.push(`<div class="token-note">${escapeHtml(prov.note || 'No usage recorded')}</div>`);
    } else {
      for (const row of byModel) {
        const modelName = row && row.model ? String(row.model) : 'unknown';
        const rowTokens = formatTokens(row && row.totalTokens);
        const rowCost = formatCost(row && row.costUsd);
        const breakdown = `in ${formatTokens(row && row.inputTokens)} \u00b7 cache r ${formatTokens(row && row.cacheReadTokens)} / w ${formatTokens(row && row.cacheWriteTokens)} \u00b7 out ${formatTokens(row && row.outputTokens)}`;
        detailLines.push(
          [
            '<div class="token-row token-model-row">',
            `  <span class="token-name" title="${escapeHtml(`${modelName}: ${breakdown}`)}">${escapeHtml(modelName)}</span>`,
            `  <span class="token-num">${escapeHtml(rowTokens)}</span>`,
            `  <span class="token-cost">${escapeHtml(rowCost)}</span>`,
            '</div>',
          ].join('\n')
        );
      }
      if (prov.note) {
        detailLines.push(`<div class="token-note">${escapeHtml(prov.note)}</div>`);
      }
    }

    return [
      '<div class="token-provider">',
      '  <div class="token-row token-provider-header">',
      `    <span class="token-name">${escapeHtml(label)}</span>`,
      `    <span class="token-num">${escapeHtml(totalTokensText)}</span>`,
      `    <span class="token-cost">${escapeHtml(totalCostText)}</span>`,
      '  </div>',
      detailLines.join('\n'),
      '</div>',
    ].join('\n');
  });

  const completeness = getTokenWindowCompleteness(windowUsage);
  const winTotals = windowUsage.totals || null;
  const winTotalLabel =
    completeness === 'unavailable'
      ? 'Total (unavailable)'
      : completeness === 'incomplete'
        ? 'Total (incomplete)'
        : 'Total';
  const winTotalTokens =
    completeness === 'unavailable' ? '\u2014' : winTotals ? formatTokens(winTotals.totalTokens) : '\u2014';
  const winTotalCost = completeness === 'unavailable' ? '' : formatTotalCostCell(winTotals);

  return [
    '<div class="token-window">',
    '  <div class="token-window-header">',
    `    <h3 class="token-window-title">${escapeHtml(title)}</h3>`,
    '    <div class="token-col-heads">',
    '      <span class="token-num">Tokens</span>',
    '      <span class="token-cost">Est.</span>',
    '    </div>',
    '  </div>',
    providerBlocks.join('\n'),
    '  <div class="token-row token-window-total">',
    `    <span class="token-name">${escapeHtml(winTotalLabel)}</span>`,
    `    <span class="token-num">${escapeHtml(winTotalTokens)}</span>`,
    `    <span class="token-cost">${escapeHtml(winTotalCost)}</span>`,
    '  </div>',
    '</div>',
  ].join('\n');
}

function renderTokensSection(tokens, options = {}) {
  const isLoading = Boolean(options.loading);
  if (!tokens || !tokens.windows) {
    return `<div class="empty-state">${escapeHtml(isLoading ? 'Scanning local token logs\u2026' : 'No token usage data yet.')}</div>`;
  }

  const assumptions = tokens.cacheRateAssumptions || { read: 0.1, write: 1.25 };
  const readRate = typeof assumptions.read === 'number' ? assumptions.read : 0.1;
  const writeRate = typeof assumptions.write === 'number' ? assumptions.write : 1.25;
  const hasAnyUnpriced = Boolean(
    (tokens.windows.today && tokens.windows.today.totals && tokens.windows.today.totals.hasUnpriced) ||
      (tokens.windows.last7d && tokens.windows.last7d.totals && tokens.windows.last7d.totals.hasUnpriced)
  );

  const noteParts = [
    `Costs are API list-price estimates with assumed cache rates (read ${readRate}\u00d7, write ${writeRate}\u00d7; unverified).`,
  ];
  if (hasAnyUnpriced) {
    noteParts.push('Blank = unpriced model; * = excludes unpriced model(s).');
  }

  return [
    `<p class="assumption-note">${escapeHtml(noteParts.join(' '))}</p>`,
    renderTokenWindow('Today', tokens.windows.today),
    renderTokenWindow('Last 7 days', tokens.windows.last7d),
  ].join('\n');
}

function formatTokensSummaryMeta(tokens, isLoading) {
  if (isLoading && !tokens) {
    return 'Scanning\u2026';
  }
  if (!tokens || !tokens.windows || !tokens.windows.today) {
    return '';
  }
  const todayWindow = tokens.windows.today;
  const completeness = getTokenWindowCompleteness(todayWindow);
  if (completeness === 'unavailable') {
    return 'Today: unavailable';
  }
  const today = todayWindow.totals;
  if (!today) {
    return '';
  }
  const cost = formatTotalCostCell(today);
  const tok = formatTokens(today.totalTokens);
  const suffix = completeness === 'incomplete' ? ' (incomplete)' : '';
  if (cost) {
    return `Today: ${tok} \u00b7 ${cost}${suffix}`;
  }
  return `Today: ${tok}${suffix}`;
}

function formatLastUpdatedText(limitsUpdatedAt, limitsLoading, tokensLoading) {
  if (limitsLoading || tokensLoading) {
    return 'Refreshing\u2026';
  }
  const local = formatLocalTime(limitsUpdatedAt);
  return local ? `Updated ${local}` : 'Not yet updated';
}

function getWebviewStyles() {
  return `
:root {
  color-scheme: light dark;
}
* {
  box-sizing: border-box;
}
body {
  margin: 0;
  padding: 10px 10px 18px;
  font-family: var(--vscode-font-family, system-ui, sans-serif);
  font-size: var(--vscode-font-size, 12px);
  color: var(--vscode-foreground);
  background: var(--vscode-sideBar-background, var(--vscode-editor-background));
  line-height: 1.4;
}
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.updated {
  font-size: 0.9em;
  color: var(--vscode-descriptionForeground);
  min-width: 0;
  overflow-wrap: anywhere;
}
.refresh-btn {
  appearance: none;
  border: 1px solid var(--vscode-button-border, var(--vscode-panel-border, transparent));
  background: var(--vscode-button-secondaryBackground, var(--vscode-button-background));
  color: var(--vscode-button-secondaryForeground, var(--vscode-button-foreground));
  border-radius: 3px;
  padding: 3px 9px;
  font-size: 0.9em;
  cursor: pointer;
  flex-shrink: 0;
}
.refresh-btn:hover {
  background: var(--vscode-button-secondaryHoverBackground, var(--vscode-button-hoverBackground));
}
.refresh-btn:focus-visible {
  outline: 1px solid var(--vscode-focusBorder);
  outline-offset: 1px;
}
.limits-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.card {
  border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.28)));
  border-radius: 5px;
  padding: 9px 10px;
  background: var(--vscode-editorWidget-background, var(--vscode-sideBarSectionHeader-background, transparent));
}
.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 6px;
  margin-bottom: 7px;
}
.card-title {
  margin: 0;
  font-size: 1em;
  font-weight: 600;
  color: var(--vscode-foreground);
}
.card-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
}
.badge {
  display: inline-block;
  padding: 1px 5px;
  border-radius: 3px;
  font-size: 0.85em;
  line-height: 1.3;
  border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
  color: var(--vscode-foreground);
  background: transparent;
}
.badge-plan {
  color: var(--vscode-badge-foreground, var(--vscode-foreground));
  background: var(--vscode-badge-background, transparent);
  border-color: transparent;
}
.badge-stale {
  margin-left: 5px;
  color: var(--vscode-editorWarning-foreground, var(--vscode-charts-yellow, #d29922));
  border-color: var(--vscode-editorWarning-foreground, var(--vscode-charts-yellow, #d29922));
  background: transparent;
}
.badge-status.status-error {
  color: var(--vscode-editorError-foreground, var(--vscode-charts-red, #f85149));
  border-color: var(--vscode-editorError-foreground, var(--vscode-charts-red, #f85149));
  background: transparent;
}
.badge-status.status-unavailable {
  color: var(--vscode-descriptionForeground);
  background: transparent;
}
.card-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.grok-entry {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.grok-entry + .grok-entry {
  padding-top: 8px;
  border-top: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.28)));
}
.grok-entry-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 6px;
}
.grok-entry-header .win-pct {
  margin-left: auto;
}
.grok-entry-title {
  margin: 0;
  font-size: 0.95em;
  font-weight: 600;
  color: var(--vscode-foreground);
}
.grok-entry-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.limit-window {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.win-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
}
.win-label {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--vscode-foreground);
}
.win-pct {
  flex-shrink: 0;
  margin-left: auto;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.win-pct.level-ok {
  color: var(--vscode-foreground);
}
.win-pct.level-warn {
  color: var(--vscode-editorWarning-foreground, var(--vscode-charts-yellow, #d29922));
}
.win-pct.level-crit {
  color: var(--vscode-editorError-foreground, var(--vscode-charts-red, #f85149));
}
.bar-track {
  width: 100%;
  height: 7px;
  border-radius: 4px;
  overflow: hidden;
  background: var(--vscode-progressBar-background, rgba(128, 128, 128, 0.2));
  background: color-mix(in srgb, var(--vscode-foreground) 14%, transparent);
}
.bar-fill {
  height: 100%;
  width: 0%;
  border-radius: 4px;
  transition: width 160ms ease-out;
}
.bar-fill.bar-ok {
  background: var(--vscode-charts-green, var(--vscode-testing-iconPassed, #2ea043));
}
.bar-fill.bar-warn {
  background: var(--vscode-editorWarning-foreground, var(--vscode-charts-yellow, #d29922));
}
.bar-fill.bar-crit {
  background: var(--vscode-editorError-foreground, var(--vscode-charts-red, #f85149));
}
.win-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 2px 8px;
  font-size: 0.85em;
  color: var(--vscode-descriptionForeground);
}
.win-detail,
.win-reset {
  min-width: 0;
  overflow-wrap: anywhere;
}
.provider-error {
  font-size: 0.88em;
  color: var(--vscode-errorForeground, var(--vscode-editorError-foreground, var(--vscode-descriptionForeground)));
  overflow-wrap: anywhere;
  border-top: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.2));
  padding-top: 5px;
}
.muted {
  color: var(--vscode-descriptionForeground);
}
.small {
  font-size: 0.88em;
}
.empty-state {
  color: var(--vscode-descriptionForeground);
  font-size: 0.92em;
  padding: 6px 2px;
}
.tokens-details {
  margin-top: 12px;
  border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.28)));
  border-radius: 5px;
  background: var(--vscode-editorWidget-background, transparent);
}
.tokens-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 2px 6px;
  padding: 8px 10px;
  cursor: pointer;
  font-weight: 600;
  list-style: none;
  user-select: none;
}
.tokens-summary::-webkit-details-marker {
  display: none;
}
.tokens-summary-label::before {
  content: '\u25b8';
  display: inline-block;
  width: 1em;
  color: var(--vscode-descriptionForeground);
}
.tokens-details[open] .tokens-summary-label::before {
  content: '\u25be';
}
.tokens-summary-label {
  min-width: 0;
}
.tokens-summary-meta {
  font-weight: 400;
  font-size: 0.85em;
  color: var(--vscode-descriptionForeground);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tokens-body {
  padding: 0 10px 10px;
  border-top: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.2));
}
.assumption-note {
  margin: 8px 0 10px;
  font-size: 0.82em;
  color: var(--vscode-descriptionForeground);
  overflow-wrap: anywhere;
}
.token-window {
  margin-top: 8px;
}
.token-window-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  padding-bottom: 3px;
  border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
  margin-bottom: 4px;
}
.token-window-title {
  margin: 0;
  font-size: 0.92em;
  font-weight: 600;
  color: var(--vscode-foreground);
}
.token-col-heads {
  display: flex;
  gap: 6px;
  font-size: 0.8em;
  color: var(--vscode-descriptionForeground);
  flex-shrink: 0;
}
.token-provider {
  margin-bottom: 6px;
}
.token-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 44px 52px;
  gap: 4px 6px;
  align-items: baseline;
  padding: 1px 0;
}
.token-provider-header {
  font-weight: 600;
}
.token-model-row {
  padding-left: 8px;
  font-size: 0.9em;
  color: var(--vscode-descriptionForeground);
}
.token-name {
  min-width: 0;
  overflow-wrap: anywhere;
}
.token-num,
.token-cost {
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.token-note {
  padding-left: 8px;
  font-size: 0.84em;
  color: var(--vscode-descriptionForeground);
  overflow-wrap: anywhere;
}
.token-window-total {
  border-top: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
  margin-top: 4px;
  padding-top: 3px;
  font-weight: 600;
}
`.trim();
}

function getWebviewScript() {
  return `
(function () {
  var vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  var limitsRoot = document.getElementById('limits-root');
  var tokensBody = document.getElementById('tokens-body');
  var tokensDetails = document.getElementById('tokens-details');
  var tokensSummaryMeta = document.getElementById('tokens-summary-meta');
  var updatedEl = document.getElementById('updated-text');
  var refreshBtn = document.getElementById('refresh-btn');

  var saved = vscode && typeof vscode.getState === 'function' ? vscode.getState() : null;
  if (saved && tokensDetails && typeof saved.tokensOpen === 'boolean') {
    tokensDetails.open = saved.tokensOpen;
  }

  function applyEnhancements(root) {
    if (!root) return;
    var fills = root.querySelectorAll('.bar-fill[data-percent]');
    for (var i = 0; i < fills.length; i += 1) {
      var raw = Number(fills[i].getAttribute('data-percent'));
      var pct = isFinite(raw) ? Math.min(100, Math.max(0, raw)) : 0;
      fills[i].style.width = pct + '%';
    }
    var resets = root.querySelectorAll('[data-reset-at]');
    for (var j = 0; j < resets.length; j += 1) {
      var iso = resets[j].getAttribute('data-reset-at');
      var ms = iso ? Date.parse(iso) : NaN;
      if (isFinite(ms)) {
        try {
          resets[j].textContent = new Date(ms).toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit'
          });
        } catch (_err) {
          resets[j].textContent = new Date(ms).toLocaleString();
        }
      }
    }
  }

  applyEnhancements(document);

  function saveState(patch) {
    if (!vscode || typeof vscode.setState !== 'function') return;
    var prev = vscode.getState() || {};
    var next = {
      tokensOpen: typeof patch.tokensOpen === 'boolean' ? patch.tokensOpen : Boolean(prev.tokensOpen),
      limitsHtml: typeof patch.limitsHtml === 'string' ? patch.limitsHtml : prev.limitsHtml,
      tokensHtml: typeof patch.tokensHtml === 'string' ? patch.tokensHtml : prev.tokensHtml,
      tokensSummaryMeta: typeof patch.tokensSummaryMeta === 'string' ? patch.tokensSummaryMeta : prev.tokensSummaryMeta,
      updatedText: typeof patch.updatedText === 'string' ? patch.updatedText : prev.updatedText
    };
    vscode.setState(next);
  }

  if (tokensDetails) {
    tokensDetails.addEventListener('toggle', function () {
      saveState({ tokensOpen: tokensDetails.open });
      if (vscode) {
        vscode.postMessage({ type: 'tokensToggle', open: tokensDetails.open });
      }
    });
  }

  if (refreshBtn) {
    refreshBtn.addEventListener('click', function () {
      if (vscode) {
        vscode.postMessage({ type: 'refresh' });
      }
    });
  }

  window.addEventListener('message', function (event) {
    var msg = event && event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'limits') {
      if (limitsRoot && typeof msg.html === 'string') {
        limitsRoot.innerHTML = msg.html;
        applyEnhancements(limitsRoot);
      }
      if (updatedEl && typeof msg.updatedText === 'string') {
        updatedEl.textContent = msg.updatedText;
      }
      saveState({ limitsHtml: msg.html, updatedText: msg.updatedText });
    } else if (msg.type === 'tokens') {
      if (tokensBody && typeof msg.html === 'string') {
        tokensBody.innerHTML = msg.html;
      }
      if (tokensSummaryMeta && typeof msg.summaryMeta === 'string') {
        tokensSummaryMeta.textContent = msg.summaryMeta;
      }
      if (updatedEl && typeof msg.updatedText === 'string') {
        updatedEl.textContent = msg.updatedText;
      }
      saveState({ tokensHtml: msg.html, tokensSummaryMeta: msg.summaryMeta, updatedText: msg.updatedText });
    } else if (msg.type === 'status') {
      if (updatedEl && typeof msg.updatedText === 'string') {
        updatedEl.textContent = msg.updatedText;
      }
      if (tokensSummaryMeta && typeof msg.summaryMeta === 'string') {
        tokensSummaryMeta.textContent = msg.summaryMeta;
      }
    }
  });

  if (vscode) {
    vscode.postMessage({ type: 'ready' });
  }
})();
`.trim();
}

function buildWebviewHtml(options = {}) {
  const safeNonce = escapeHtml(options.nonce || '');
  const limits = options.limits || null;
  const tokens = options.tokens || null;
  const limitsLoading = Boolean(options.limitsLoading);
  const tokensLoading = Boolean(options.tokensLoading);
  const tokensOpen = Boolean(options.tokensOpen);
  const updatedText = formatLastUpdatedText(options.limitsUpdatedAt || options.lastUpdated, limitsLoading, tokensLoading);
  const summaryMeta = formatTokensSummaryMeta(tokens, tokensLoading);

  const csp = `default-src 'none'; style-src 'nonce-${safeNonce}'; script-src 'nonce-${safeNonce}';`;
  const limitsHtml = renderLimitsSection(limits, { loading: limitsLoading });
  const tokensHtml = renderTokensSection(tokens, { loading: tokensLoading });
  const openAttr = tokensOpen ? ' open' : '';

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="UTF-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0">',
    `  <meta http-equiv="Content-Security-Policy" content="${csp}">`,
    '  <title>Agent Usage</title>',
    `  <style nonce="${safeNonce}">${getWebviewStyles()}</style>`,
    '</head>',
    '<body>',
    '  <header class="topbar">',
    `    <span id="updated-text" class="updated">${escapeHtml(updatedText)}</span>`,
    '    <button id="refresh-btn" class="refresh-btn" type="button">Refresh</button>',
    '  </header>',
    '  <main>',
    `    <section id="limits-root" class="limits-list" aria-label="Plan limits">${limitsHtml}</section>`,
    `    <details id="tokens-details" class="tokens-details"${openAttr}>`,
    '      <summary class="tokens-summary">',
    '        <span class="tokens-summary-label">Tokens &amp; est. cost</span>',
    `        <span id="tokens-summary-meta" class="tokens-summary-meta">${escapeHtml(summaryMeta)}</span>`,
    '      </summary>',
    `      <div id="tokens-body" class="tokens-body">${tokensHtml}</div>`,
    '    </details>',
    '  </main>',
    `  <script nonce="${safeNonce}">${getWebviewScript()}</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

module.exports = {
  escapeHtml,
  getBarLevel,
  formatPercent,
  formatAge,
  formatReset,
  formatTokens,
  formatCost,
  formatStatusBarText,
  formatStatusBarTooltip,
  formatTokensSummaryMeta,
  formatLastUpdatedText,
  renderLimitsSection,
  renderTokensSection,
  buildWebviewHtml,
};
