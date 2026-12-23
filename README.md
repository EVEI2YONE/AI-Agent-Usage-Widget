# Agent Usage Widget

Local VS Code extension that displays plan usage limits and estimated token costs for **Claude Code**, **OpenAI Codex**, **Antigravity**, and **Grok**.

Zero npm dependencies, plain CommonJS, no build step.

## What It Shows

- **Activity Bar view (`Agent Usage`)**: Plan limit cards first, one per tool, with usage bars that shift color at **75%** (warning) and **90%** (critical) using VS Code theme variables (light and dark).
  - Shows percent used, reset time in local time (raw `resetText` when `resetAt` is unavailable), stale/age hints (e.g., Codex rollout file age), and provider error lines.
- **Status bar item**: Highest used percent per tool (e.g. `Claude 69% · Codex 57% · AG 14% · Grok 58%`). Clicking focuses the panel.
- **Tokens & estimated cost** (collapsed `<details>`): Today and Last 7 days per tool and per model.
  - Blank cost cell for unpriced models.
  - Costs are **API list-price estimates** using unverified assumed cache multipliers (`read 0.1×`, `write 1.25×`).
  - Antigravity displays `No token data available`.
- **Independent refreshes**: Plan limits render as soon as they arrive; token log scanning runs separately and never delays limits. Duplicate concurrent refreshes of the same kind are skipped.
- **State preservation**: The `<details>` open/closed state and last fetched data persist across refreshes and when hiding/re-showing the view.

## Commands & Settings

- `Agent Usage: Refresh Agent Usage` (`agentUsageWidget.refresh`) — refreshes limits and token usage immediately.
- `Agent Usage: Focus Agent Usage` (`agentUsageWidget.focus`) — opens the Activity Bar container and focuses the view.
- `agentUsageWidget.refreshIntervalMinutes` — automatic refresh interval in minutes (default: `5`, minimum: `1`).

## Privacy

- Never reads credential/token files and never calls HTTP APIs directly.
- Never reads, stores, or displays prompt/message text or emails.

## Install

On Windows PowerShell 5.1:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install.ps1
```

This packages a `.vsix` containing only runtime files (`package.json`, `extension.js`, `src/`, `media/`, `README.md`) and installs it with `%LOCALAPPDATA%\Programs\Microsoft VS Code\bin\code.cmd --install-extension <vsix> --force`.

## Test

```powershell
node --test test/limits.test.js test/tokens.test.js test/webview.test.js
```
