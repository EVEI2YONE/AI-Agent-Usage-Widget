# Agent Usage Widget

Local VS Code extension that displays plan usage limits and estimated token costs for **Claude Code**, **OpenAI Codex**, **Antigravity**, and **Grok**.

Zero npm dependencies, plain CommonJS, no build step.

## What It Shows

- **Activity Bar view (`Agent Usage`)**: Plan limit cards first, one per tool, with usage bars that shift color at **75%** (warning) and **90%** (critical) using VS Code theme variables (light and dark).
  - Shows percent used, reset time in local time (raw `resetText` when `resetAt` is unavailable), stale/age hints (e.g., Codex rollout file age), and provider error lines.
  - Codex limits are read live through `codex app-server` (the desktop app's `codex.exe`). If that fails, they come from the recent session rollout files and are shown with their age.
- **Status bar item**: Highest used percent per tool (e.g. `Claude 69% · Codex 57% · AG 14% · Grok 58%`). Clicking focuses the panel.
- **Tokens & estimated cost** (collapsed `<details>`): Today and Last 7 days per tool and per model.
  - Blank cost cell for unpriced models.
  - Costs are **API list-price estimates** using unverified assumed cache multipliers (`read 0.1×`, `write 1.25×`).
  - Antigravity displays `No token data available`.
- **Independent refreshes**: Plan limits render as soon as they arrive; token log scanning runs separately and never delays limits. Duplicate concurrent refreshes of the same kind are skipped.
- **State preservation**: The `<details>` open/closed state and last fetched data persist across refreshes and when hiding/re-showing the view.

## Grok Bot on Windows

The Grok Bot card uses the optional Grok Bot desktop bridge. Open the Grok Bot desktop app in the same Windows session as VS Code. The extension runs `grokbot.exe usage --summary --json` and looks for the bridge at `%LOCALAPPDATA%\Programs\Grok Bot Bridge\grokbot.exe` or on `PATH`. Set `GROKBOT_CLI_PATH` to the full executable path to use a different installation.

The **Refresh Agent Usage** command or the panel's refresh button may briefly bring Grok Bot to the foreground. Automatic refresh runs in the background.

The **Grok** card keeps Grok Bot and Grok Build as separate entries. Grok Build calls the same signed-in Plan & Usage requests the desktop app uses: `GetCurrentPeriodUsage` and `GetPlanInfo`. That reading works while Grok Build is closed, as long as the desktop app is installed and signed in.

When the bridge reports only the plan and weekly percentage, the Grok Bot entry shows those values and omits reset and limit details. A failed Grok Bot refresh can show the last reported weekly percentage as stale and hides the live meter. If the bridge is missing or there is no prior reading to show after a failed refresh, the Grok Bot entry shows unavailable or an error.

## GitHub Copilot

The card uses the optional read-only quota observer from the shared `agent-team` skill, at `skills/agent-team/scripts/copilot-usage/read.mjs` inside `CODEX_HOME` (default `~/.codex`). It needs the observer's installed dependencies, a supported Node.js runtime (20.19.x or newer 20.x, or 22.12 and later), and an existing authenticated Copilot session. The card shows percentage used for reported quotas and labels unknown and unlimited quotas separately.

## Commands & Settings

- `Agent Usage: Refresh Agent Usage` (`agentUsageWidget.refresh`) — refreshes limits and token usage immediately.
- `Agent Usage: Focus Agent Usage` (`agentUsageWidget.focus`) — opens the Activity Bar container and focuses the view.
- `Agent Usage: Open usage snapshot file` (`agentUsageWidget.openSnapshot`) — opens `~/.agent-usage/usage.json` in the editor.
- `agentUsageWidget.refreshIntervalMinutes` — automatic refresh interval in minutes (default: `5`, minimum: `1`).
- `agentUsageWidget.writeSnapshotFile` — write the usage snapshot file for other AI agents (default: `true`).

## For other agents

Refresh on demand (even when VS Code is closed):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<repo>\vscode\scripts\usage.ps1"
```

Optional flags: `--tokens` (also scan token logs; otherwise previous token data is kept) and `--full` (print the entire snapshot instead of just `{updatedAt, agents}`).

When `agentUsageWidget.writeSnapshotFile` is enabled (default), the extension and CLI both write an atomic JSON snapshot to:

`%USERPROFILE%\.agent-usage\usage.json` (`~/.agent-usage/usage.json`)

Top-level fields (no emails, message text, or file paths):

- `schemaVersion` — schema version (`2`).
- `updatedAt` — ISO 8601 timestamp of the last write.
- `refreshIntervalMinutes` — configured automatic refresh interval (minutes).
- `limitsUpdatedAt` — ISO 8601 timestamp of the last plan limits refresh (or `null`).
- `tokensUpdatedAt` — ISO 8601 timestamp of the last token log scan (or `null`).
- `agents` — normalized array with one entry per quota pool (`claude`, `codex`, `agy` with `gemini` and `claude-gpt`, `grok`):
  - `agent` — `"claude" | "codex" | "agy" | "grok"`.
  - `pool` — `"default"`, or `"gemini"` / `"claude-gpt"` for `agy`.
  - `available` — `true` (confirmed headroom), `false` (any fresh window has `0` remaining), or `null` (unknown: provider failed or stale).
  - `fiveHourRemainingPercent` — remaining percent for the 5-hour/session window (or `null`).
  - `weeklyRemainingPercent` — remaining percent for the overall weekly window (or `null`; excludes Claude per-model weekly lines).
  - `otherRemainingPercent` — remaining percent for other windows such as Grok's single window (or `null`).
  - `tightestRemainingPercent` — lowest remaining percent among fresh windows in the pool, including Claude per-model weekly lines (or `null`).
  - `tightestWindow` — window id of the tightest fresh window (or `null`).
  - `resetsAt` — ISO 8601 reset timestamp for the tightest window (or stale window), or `null`.
  - `resetText` — raw reset text when available (or `null`).
  - `stale` — `true` when the provider failed, has no data, or a window reset has passed.
  - `asOf` — ISO 8601 timestamp when that provider's limits were fetched (or `null`).
- `limits` — array of provider limit objects from `getAllLimits`.
- `tokens` — token usage and estimated cost object from `getTokenUsage` (or `null` before the first scan).

**Routing rule:** Skip entries where `available` is `false`; treat `available: null` or `stale: true` as unknown; prefer the highest `tightestRemainingPercent` among agents suitable for the task; avoid agents under `15%`.

**Staleness:** Background updates only run while VS Code is running. Run `scripts\usage.ps1` to refresh on demand. Compare `updatedAt` against the current time; treat the snapshot as stale if it is older than roughly 2–3× `refreshIntervalMinutes` (and check `limitsUpdatedAt`, `tokensUpdatedAt`, `agents[].stale`, and per-window `stale` flags).

One-line prompt to paste to another agent:

> Run `powershell -NoProfile -ExecutionPolicy Bypass -File "<repo>\vscode\scripts\usage.ps1"` (or read `~/.agent-usage/usage.json`), report each agent pool's remaining headroom, and pick the suitable agent with the highest `tightestRemainingPercent` (skip `available=false`, treat `null` or `stale` as unknown, avoid under 15%).

## Privacy

- Grok Build usage decrypts the desktop access token in memory and calls the Plan & Usage Dashboard RPCs. The token is not stored or displayed.
- Never reads, stores, or displays prompt/message text or emails.

## Install

Run these commands from the `vscode/` folder. In the paths above, `<repo>` is where you cloned this repository.

On Windows PowerShell 5.1:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install.ps1
```

This packages a `.vsix` containing only runtime files (`package.json`, `extension.js`, `src/`, `media/`, `README.md`) and installs it with `%LOCALAPPDATA%\Programs\Microsoft VS Code\bin\code.cmd --install-extension <vsix> --force`.

## Test

```powershell
node --test test/limits.test.js test/tokens.test.js test/webview.test.js test/snapshot.test.js
```
