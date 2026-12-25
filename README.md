# Usage Widget

This repository holds separate implementations for different platforms. Each runs on its own.

| Implementation | Location | Docs |
|---|---|---|
| Claude Code widget engine and Windows standalone app | repository root (`usage-engine.js`, `app/`) | below |
| VS Code extension | `vscode/` | [vscode/README.md](vscode/README.md) |
| Windows tray popup | `tray/` | [tray/README.md](tray/README.md) |

---

# Usage Widget engine

Token usage snapshot for Claude Code, Codex and Grok. The engine reads the transcript and session folders on this machine, totals tokens over rolling windows and two weekly views, and prints one JSON snapshot. A diagnostics report explains the data behind it.

The mini view is the band above the prompt, drawn on the terminal and desktop surfaces. The expanded view is the pane: Expand or `/usage-widget` opens it as a popup, and Pin keeps it on screen. The app owns its own tray; this widget supplies the content.

## Requirements

- Node.js 18 or newer (tested on Node 24 only). No dependencies, no installs, no network access.

## Run

```
node usage-engine.js --json        [--now <ISO>] [--week-start mon|sun] [--cache <path>]
node usage-engine.js --diagnostics [--now <ISO>] [--week-start mon|sun] [--cache <path>]
```

- `--json` prints the snapshot (see Snapshot) to stdout.
- `--diagnostics` prints a plain-text report per provider: data roots (names only), files, bytes, lines, usage records, duplicates skipped, parse errors, events kept, time range, the eight windows, both weekly views, Codex limits, the cross-checks and the notes.
- `--now` pins the clock (default: the current time). `--week-start` sets the calendar week start (default `mon`). `--cache` moves the index (default `.cache/usage-index.json`, next to the engine).
- Exit codes: 0 when the program runs (provider problems go into `errors`, never into the exit code); 2 for bad arguments; 1 if the program itself crashes.

Tests: `node --test` (no arguments) or `node --test test/usage-engine.test.js`. On Node 24, `node --test test/` fails because the runner treats the folder as a module.

## Data sources

| Provider | Root | Files read | Fields used |
|---|---|---|---|
| Claude Code | `$CLAUDE_CONFIG_DIR`, else `~/.claude` | `projects/**/*.jsonl`, including `<session>/subagents/*.jsonl` | `timestamp`, `message.id` (falls back to `requestId`), `message.usage` |
| Codex | `$CODEX_HOME`, else `~/.codex` | `sessions/**/*.jsonl` and `archived_sessions/**/*.jsonl` | `token_count` events: `payload.info.total_token_usage` (cumulative), `payload.rate_limits` |
| Grok | `~/.grok` | `sessions/<cwd>/<session>/usage.json` only | `turns[].endedAt`, the turn token fields, `session` totals, `updatedAt` |

Nothing else is opened. The engine never opens `auth.json`, `*.lock`, `.env`, `.sandbox*`, `chat_history.jsonl`, `prompt_context.json`, `system_prompt.txt`, `tool_definitions.json`, `*.bak`, `*.tmp`, or anything under `~/.grok/bin`. Grok's `events.jsonl` is not read: every turn already carries `endedAt`, and the `turn_ended` records have no turn number to match on.

A missing data root is not an error. The provider is reported as unavailable with a note.

## Token categories

- `fresh`: input that was not served from cache. Claude: `input_tokens`. Codex and Grok: input minus cached read minus cache write, floored at 0. The subtraction assumes cache write sits inside input; on the local data cache read and cache write never exceeded input.
- `cacheWrite`: Claude `cache_creation_input_tokens`; Codex `cache_write_input_tokens`; Grok `cacheCreationTokens`.
- `cacheRead`: Claude `cache_read_input_tokens`; Codex `cached_input_tokens`; Grok `cachedReadTokens`.
- `output`: Claude `output_tokens`; Codex `output_tokens`; Grok `outputTokens`. Reasoning tokens are already inside output and are not added again.
- `total` = fresh + cacheWrite + cacheRead + output.
- `excludingCacheReads` = fresh + cacheWrite + output. This is the headline figure; `total` is shown next to it.

## Rolling windows

Each window is its last `count` buckets, including the current partial bucket. Buckets under one day sit on the UTC epoch grid. Day buckets (the `1w` window) sit on local midnight. An event counts in the bucket that contains its timestamp. A window's `start` is its oldest bucket's start; its `end` is `now`.

| id | label | bucket | count | span |
|---|---|---|---|---|
| 5m | 5 min | 1 min | 5 | 5 minutes |
| 15m | 15 min | 1 min | 15 | 15 minutes |
| 30m | 30 min | 5 min | 6 | 30 minutes |
| 1h | 1 hour | 5 min | 12 | 1 hour |
| 4h | 4 hours | 15 min | 16 | 4 hours |
| 8h | 8 hours | 30 min | 16 | 8 hours |
| 1d | 1 day | 1 hour | 24 | 1 day |
| 1w | 1 week | 1 local day | 7 | 7 local days |

For `1w`, `bucketMs` is reported as the nominal 86400000, because local days can be 23 or 25 hours long.

## Weekly views

- Calendar week: from the most recent Monday 00:00 local (Sunday 00:00 with `--week-start sun`) to now.
- Rolling week, Codex (`source: "provider"`): the anchor is `secondary.resets_at` minus 7 days, and `resetAt` is `secondary.resets_at`. Tokens are summed from events in [anchor, now]. If `resetAt` is not in the future, the view is `stale` and not `active`.
- Rolling week, Claude and Grok (`source: "inferred"`): events are sorted by time. The first event starts a window; the next window starts at the first event at or after the previous window's end. The last window is the current one, and it is `active` while now is before anchor plus 7 days. When it is not active, the tokens are zero and the next usage starts a new window. A gap of seven days with no events forces the next event to start a new window, so the chain can be reproduced from any later point.

## Snapshot

`--json` output, schema 1: `schema`, `generatedAt`, `weekStart`, `providers` (`claude`, `codex`, `grok`) and `errors`. Each provider has `id`, `label`, `available`, `newestEventAt`, `windows` (the eight above, in order, each with `tokens`, `total`, `excludingCacheReads`, `events` and `buckets`), `weekly` (`rolling` and `calendar`), `limits` (Codex only, otherwise null) and `diagnostics`. Timestamps are ISO-8601 UTC and token counts are integers. The full contract is in `.conversation-orchestrator/conversations/usage-widget-1/scope.md`.

An unavailable provider reports `available: false`, eight zero windows, and a note in `diagnostics.notes`.

## Dedupe and cross-checks

- Claude: one API response can appear on several lines, including in subagent files, with the same `message.id`. Each id counts once across all files. On the local data, 9 ids had copies that differ only in `output_tokens`, with the last copy holding the largest value. The engine uses the field-wise maximum and the earliest timestamp.
- Codex: `total_token_usage` is cumulative per file. Each change is one event. A lower total starts a new baseline, and the new reading is the delta. Check: per-file delta sums equal the last cumulative total, plus the totals retired at each reset.
- Grok: each turn is one event at its `endedAt`. Check: turn sums equal the session totals. Session totals that no turn covers are placed at `updatedAt` and make the time source `approx`.
- Records with zero tokens are not events. They still count as usage records and as dedupe keys. Records without a valid timestamp are skipped and noted.
- `events kept` in the diagnostics is the number of unique events with tokens, at any time. Windows use only events at or before `--now`.

## Index

`.cache/usage-index.json`, next to the engine, is created on the first run. Each file is keyed by a SHA-256 digest of its provider and path; the path itself is not stored. Per file the index keeps the size, the modification time, the byte offset of the last complete line, counts, and compact events `{t, f, w, r, o, k}`. Codex files also keep the last cumulative reading and the latest rate limits. No message text, prompts, tool inputs, file contents or user paths are stored.

A file that grew is read from its last complete line onward. A file that shrank, or kept its size but changed its modification time, is parsed again. A corrupt or older-format index is rebuilt, and a note says so. Delete `.cache` to start cold. The index is written through a temporary file and renamed, so a reader never sees a partial file.

## Surfaces

Expand, on the band above the prompt, and `/usage-widget` open the pane as a popup. It asks for focus when it opens, and Escape closes it.

- Pin keeps the pane on screen across sessions: it opens again at session start, and Escape does not close it. The widget keeps the pin itself, because this build gives mods no app-level pin.
- Unpin clears the pin and closes the pane.
- Minimize closes the pane for now and leaves the pin as it is.

The band is drawn on the terminal and desktop surfaces only; VS Code shows no band, so the pane is the only widget surface there. The surface decides placement, docked beside the transcript or inline above the prompt, so the pane is not a floating window.

## Standalone app

`app\UsageWidget.exe` shows the same usage figures outside Claude Code, in windows that stay above other applications while pinned. It reads only the engine's output.

- Build: `app\build.cmd` compiles `app\UsageWidget.cs` with the .NET Framework 4 compiler (`csc.exe` in `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319`). It needs no other dependencies.
- Run: `app\UsageWidget.exe`. Starting it again exits quietly, so only one instance runs. `app\UsageWidget.exe --selftest` runs one `--json` and one `--diagnostics` call, prints the exit code and byte count of each, and exits 0 or 1. It shows no window.
- Mini window: small and borderless, with one row per provider (the 5m, 1h, 1d and 1w figures, plus Codex's weekly used %). Drag it with the mouse; double-click opens the details window.
- Details window: resizable, with a Usage tab (the same content as the Claude pane) and a Diagnostics tab (the engine's `--diagnostics` text). Buttons: Refresh and Pin on top.
- Pin on top: on by default. While pinned, both windows stay above other applications. Toggle it from the details window or the tray menu.
- Tray menu: Show mini, Show details, Pin on top, Refresh now, Quit. Closing a window hides it; only Quit exits.
- Refresh: the engine runs at start, every 30 seconds, and on Refresh now or the Refresh button. A failed refresh keeps the last good data and shows `Refresh failed: <reason>` in both windows.
- Settings: `%APPDATA%\UsageWidget\settings.json` holds `pinned`, `nodePath`, `enginePath`, `miniX`, `miniY`, `detailsX`, `detailsY`, `detailsW` and `detailsH`. It is created with defaults on first run and saved on each change. Set `nodePath` or `enginePath` there to use another node or engine.
- `node` must be on PATH, unless `nodePath` names it.

## Tests

`test/usage-engine.test.js` (node:test) with fixtures in `test/fixtures/`. The fixtures are synthetic. They cover bucket alignment, window sums, dedupe, the Codex reset, the rolling gap, the Monday boundary, malformed lines, Grok turn sums, the snapshot contract (`validateSnapshot`), the incremental index and bad arguments.
