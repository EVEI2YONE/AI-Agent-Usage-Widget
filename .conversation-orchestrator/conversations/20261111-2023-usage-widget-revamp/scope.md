# Scope: Usage Widget revamp (run 20261111-2023-usage-widget-revamp)

## Intent
Revamp the standalone app (`app/UsageWidget.cs`) into one floating window over every app. It opens at start, with no tray icon. Three scopes: full diagnostics, a 15-minute mini view, and a token-to-cost switch.

## In
- Engine (`usage-engine.js`): per-model token breakdown per provider; token-to-cost converter. Rates: a project table copied from `~/.claude/skills/token-report/pricing.json` (Sonnet 5.5, Haiku 5.5).
- Full view: tabs Summary, Claude, Codex, Grok. Keep the rolling-bucket metrics and the model, efficiency, session and total details.
- Mini view: tokens in the last 15 minutes per provider.
- Dock snaps to a screen edge. Pin keeps the window topmost and restores its pinned position after a work-area change.
- Token/cost switch on every view.
- Engine tests, selftest, README.

## Out
Claude Code mod (`dev-mods/…`), OS tray, network, installs.

## Constraints
Node 18+, no dependencies. .NET Framework 4 `csc` build. Keep the 30-second refresh. Git repo on `main`, baseline `6f76ac0`; `.cache/` and `app/UsageWidget.exe` ignored.

## Acceptance
- A1: window shows at start, topmost, no tray icon.
- A2: tabs show the metrics above.
- A3: mini view shows 15-minute tokens per provider.
- A4: dock snaps to an edge; pin restores position after a work-area change.
- A5: the switch changes every figure; unpriced figures show `n/a`.
- A6: engine tests and app build pass.
- A7: each view is rendered and checked visually (screenshot) before done.

## Decisions
- Unpriced costs (Codex, Grok, other models) show `n/a`.
- "medium" = Summary tab. "Dock" = snap to a screen edge.
