'use strict';

const crypto = require('node:crypto');
const vscode = require('vscode');
const { getAllLimits } = require('./src/limits');
const { getTokenUsage } = require('./src/tokens');
const { getSnapshotPath, writeSnapshot } = require('./src/snapshot');
const {
  buildWebviewHtml,
  renderLimitsSection,
  renderTokensSection,
  formatStatusBarText,
  formatStatusBarTooltip,
  formatTokensSummaryMeta,
  formatLastUpdatedText,
} = require('./src/webview');

const VIEW_CONTAINER_ID = 'agentUsageWidget';
const VIEW_ID = 'agentUsageWidget.view';
const CMD_REFRESH = 'agentUsageWidget.refresh';
const CMD_FOCUS = 'agentUsageWidget.focus';
const CMD_OPEN_SNAPSHOT = 'agentUsageWidget.openSnapshot';
const CONFIG_SECTION = 'agentUsageWidget';
const CONFIG_INTERVAL_KEY = 'refreshIntervalMinutes';
const CONFIG_SNAPSHOT_ENABLED_KEY = 'writeSnapshotFile';
const DEFAULT_INTERVAL_MINUTES = 5;
const DEFAULT_SNAPSHOT_ENABLED = true;
const MIN_INTERVAL_MINUTES = 1;
const MAX_INTERVAL_MINUTES = 1440;

function getRefreshIntervalMinutes() {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const raw = Number(cfg.get(CONFIG_INTERVAL_KEY, DEFAULT_INTERVAL_MINUTES));
  return Number.isFinite(raw)
    ? Math.min(MAX_INTERVAL_MINUTES, Math.max(MIN_INTERVAL_MINUTES, raw))
    : DEFAULT_INTERVAL_MINUTES;
}

function getRefreshIntervalMs() {
  return getRefreshIntervalMinutes() * 60 * 1000;
}

function isSnapshotEnabled() {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  return cfg.get(CONFIG_SNAPSHOT_ENABLED_KEY, DEFAULT_SNAPSHOT_ENABLED) !== false;
}

function createNonce() {
  return crypto.randomBytes(16).toString('base64');
}

function activate(context) {
  let currentView = null;
  let lastLimits = null;
  let lastTokens = null;
  let limitsUpdatedAt = null;
  let tokensUpdatedAt = null;
  let limitsInFlight = false;
  let manualLimitsPending = false;
  let manualLimitsInFlight = false;
  let tokensInFlight = false;
  let tokensOpen = false;
  let timer = null;
  let disposed = false;

  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.text = 'Agent Usage';
  statusBarItem.tooltip = 'Loading agent usage limits...';
  statusBarItem.command = CMD_FOCUS;
  statusBarItem.show();

  function updateStatusBar() {
    if (disposed) {
      return;
    }
    statusBarItem.text = formatStatusBarText(lastLimits);
    statusBarItem.tooltip = formatStatusBarTooltip(lastLimits, limitsUpdatedAt);
  }

  function postMessage(msg) {
    if (disposed || !currentView || !currentView.webview) {
      return;
    }
    try {
      currentView.webview.postMessage(msg);
    } catch {
      // Ignore postMessage errors if the view is closing.
    }
  }

  function postLimitsUpdate() {
    postMessage({
      type: 'limits',
      html: renderLimitsSection(lastLimits, { loading: limitsInFlight }),
      updatedText: formatLastUpdatedText(limitsUpdatedAt, limitsInFlight, tokensInFlight),
    });
  }

  function postTokensUpdate() {
    postMessage({
      type: 'tokens',
      html: renderTokensSection(lastTokens, { loading: tokensInFlight }),
      summaryMeta: formatTokensSummaryMeta(lastTokens, tokensInFlight),
      updatedText: formatLastUpdatedText(limitsUpdatedAt, limitsInFlight, tokensInFlight),
    });
  }

  function postStatusOnly() {
    postMessage({
      type: 'status',
      updatedText: formatLastUpdatedText(limitsUpdatedAt, limitsInFlight, tokensInFlight),
      summaryMeta: formatTokensSummaryMeta(lastTokens, tokensInFlight),
    });
  }

  function persistSnapshot() {
    if (disposed || !isSnapshotEnabled()) {
      return;
    }
    void writeSnapshot({
      refreshIntervalMinutes: getRefreshIntervalMinutes(),
      limitsUpdatedAt,
      tokensUpdatedAt,
      limits: lastLimits || [],
      tokens: lastTokens,
    });
  }

  async function refreshLimits(interactive = false) {
    if (disposed) {
      return;
    }
    if (limitsInFlight) {
      if (interactive && !manualLimitsInFlight) {
        manualLimitsPending = true;
      }
      return;
    }
    limitsInFlight = true;
    manualLimitsInFlight = interactive;
    postStatusOnly();
    let updated = false;
    try {
      const limits = await getAllLimits({ grokBotInteractive: interactive });
      if (disposed) {
        return;
      }
      lastLimits = limits;
      limitsUpdatedAt = new Date().toISOString();
      updated = true;
    } catch {
      // Keep lastLimits if an unexpected top-level error occurs.
    } finally {
      limitsInFlight = false;
      manualLimitsInFlight = false;
      const retry = manualLimitsPending
        && (!updated || lastLimits.find((item) => item.provider === 'grok-bot')?.status !== 'ok');
      manualLimitsPending = false;
      if (!disposed) {
        updateStatusBar();
        postLimitsUpdate();
        if (updated) {
          persistSnapshot();
        }
        if (retry) {
          void refreshLimits(true);
        }
      }
    }
  }

  async function refreshTokens() {
    if (disposed || tokensInFlight) {
      return;
    }
    tokensInFlight = true;
    postStatusOnly();
    let updated = false;
    try {
      const tokens = await getTokenUsage();
      if (disposed) {
        return;
      }
      lastTokens = tokens;
      tokensUpdatedAt = new Date().toISOString();
      updated = true;
    } catch {
      // Keep lastTokens if an unexpected top-level error occurs.
    } finally {
      tokensInFlight = false;
      if (!disposed) {
        postTokensUpdate();
        if (updated) {
          persistSnapshot();
        }
      }
    }
  }

  function refreshAll(interactive = false) {
    void refreshLimits(interactive);
    void refreshTokens();
  }

  function restartTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (disposed) {
      return;
    }
    timer = setInterval(() => {
      refreshAll();
    }, getRefreshIntervalMs());
  }

  const provider = {
    resolveWebviewView(webviewView) {
      currentView = webviewView;
      webviewView.webview.options = {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
      };

      webviewView.webview.html = buildWebviewHtml({
        nonce: createNonce(),
        limits: lastLimits,
        tokens: lastTokens,
        limitsUpdatedAt,
        limitsLoading: limitsInFlight,
        tokensLoading: tokensInFlight,
        tokensOpen,
      });

      const msgSub = webviewView.webview.onDidReceiveMessage((msg) => {
        if (!msg || typeof msg !== 'object') {
          return;
        }
        if (msg.type === 'refresh') {
          refreshAll(true);
        } else if (msg.type === 'tokensToggle') {
          tokensOpen = Boolean(msg.open);
        } else if (msg.type === 'ready') {
          if (lastLimits !== null || limitsInFlight) {
            postLimitsUpdate();
          }
          if (lastTokens !== null || tokensInFlight) {
            postTokensUpdate();
          }
        }
      });

      const visSub = webviewView.onDidChangeVisibility(() => {
        if (webviewView.visible) {
          postLimitsUpdate();
          postTokensUpdate();
        }
      });

      webviewView.onDidDispose(() => {
        msgSub.dispose();
        visSub.dispose();
        if (currentView === webviewView) {
          currentView = null;
        }
      });
    },
  };

  const viewReg = vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
    webviewOptions: { retainContextWhenHidden: true },
  });

  const refreshCmd = vscode.commands.registerCommand(CMD_REFRESH, () => {
    refreshAll(true);
  });

  const focusCmd = vscode.commands.registerCommand(CMD_FOCUS, async () => {
    try {
      await vscode.commands.executeCommand(`workbench.view.extension.${VIEW_CONTAINER_ID}`);
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    } catch {
      // Fallback if view container command is unavailable.
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    }
  });

  const openSnapshotCmd = vscode.commands.registerCommand(CMD_OPEN_SNAPSHOT, async () => {
    const filePath = getSnapshotPath();
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      await vscode.window.showTextDocument(doc);
    } catch {
      const msg = isSnapshotEnabled()
        ? 'Usage snapshot file not found yet. Wait for the first refresh or run "Refresh Agent Usage".'
        : 'Usage snapshot file not found. Enable "agentUsageWidget.writeSnapshotFile" to generate it.';
      void vscode.window.showInformationMessage(msg);
    }
  });

  const configSub = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration(`${CONFIG_SECTION}.${CONFIG_INTERVAL_KEY}`)) {
      restartTimer();
    }
  });

  context.subscriptions.push(
    statusBarItem,
    viewReg,
    refreshCmd,
    focusCmd,
    openSnapshotCmd,
    configSub,
    {
      dispose() {
        disposed = true;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        currentView = null;
      },
    }
  );

  restartTimer();
  refreshAll();
}

function deactivate() {
  // All resources are cleaned up via context.subscriptions.
}

module.exports = {
  activate,
  deactivate,
  getRefreshIntervalMs,
  getRefreshIntervalMinutes,
  isSnapshotEnabled,
};
