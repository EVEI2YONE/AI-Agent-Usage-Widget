# Scope: Usage Widget revamp (run 20261111-2023-usage-widget-revamp)

## Intent
Revamp the standalone app (`app/UsageWidget.cs`) into one floating window over every app. It opens at start. No system tray icon. Three scopes: full diagnostics, a 15-minute mini view, and a token-to-cost switch.

## In
- Engine (`usage-engine.js`): per-model token breakdown per provider, and a token-to-cost converter. Rates come from a rate table in the project, copied from `~/.claude/skills/token-report/pricing.json` (Claude Sonnet 5.5 and Haiku 5.5 only).
- Full view, tabs Summary, Claude, Codex, Grok. Summary shows totals and top-line figures. Keep the rolling-bucket metrics and the model, efficiency, session and total details.
- Mini view: tokens in the last 15 minutes per provider.
- Dock: snaps the window to a screen edge. Pin: topmost, and restores the pinned position after the work area changes (tray or taskbar resize).
- Token/cost switch on every view.
- Engine tests, selftest, README.

## Out
The Claude Code mod (`dev-mods/…`), the OS tray, network, installs. Costs for Codex and Grok show n/a.

## Constraints
Node 18+, no dependencies. .NET Framework 4 `csc` build. Read only the paths the engine reads today. Keep the 30-second refresh.

## Acceptance
- A1: window shows at start, topmost, no tray icon.
- A2: tabs show the metrics above.
- A3: mini view shows 15-minute tokens per provider.
- A4: dock snaps to an edge; pin restores position after a work-area change.
- A5: the switch changes every figure; unpriced figures read n/a.
- A6: engine tests and the app build pass.

## Assumptions (change if wrong)
- "medium" in the request is read as a Summary tab.
- "Dock" means snap to a screen edge.
