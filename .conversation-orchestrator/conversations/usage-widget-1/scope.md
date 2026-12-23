# Scope: usage widget (run usage-widget-1)

Written by: conversation-orchestrator, once. Read by both builders (T1-engine, T2-mod) and by the user.

## Intent

A pinnable widget that shows token usage for Claude Code, Codex and Grok over rolling windows (5m, 15m, 30m, 1h, 4h, 8h, 1d, 1w), each bucketed on a fixed grid, plus two weekly views: the provider's rolling weekly reset, and the calendar week. Two faces, one snapshot:

- Mini tray: the band above the prompt (`AbovePrompt`), shown while pinned.
- Expanded tray: a pane (`Pane`), opened by "Pop out".

Plus a diagnostics CLI for the data itself.

## In scope

1. Engine: `C:\Users\azva_\Documents\Repos\Usage Widget\usage-engine.js`. One file, Node 18 or newer, no dependencies.
2. Tests: `C:\Users\azva_\Documents\Repos\Usage Widget\test\usage-engine.test.js` (node:test), fixtures in `test\fixtures\`.
3. README: `C:\Users\azva_\Documents\Repos\Usage Widget\README.md`.
4. Mod: `C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget\` (T2 only).

## Out of scope

- No OS tray icon and no separate OS window. This engine has no such surface (checked: the type file has no tray, widget or pop-out names).
- No network calls. No installs. No git commands that change state. No commits.
- No writes outside the project folder (`.cache/` lives there) and the mod folder.
- No writes to `~/.claude`, `~/.codex`, `~/.grok`.
- No dollar costs. Grok reports `costUsdTicks`; it is not requested.

## Data sources (checked on this machine, 2026-11-11; key names and counts only)

### Claude Code

- Root: `$CLAUDE_CONFIG_DIR`, else `~/.claude`. Read `projects/**/*.jsonl`, including `<session>/subagents/*.jsonl`. About 798 files, about 728 MB.
- Record fields: `type`, `timestamp` (ISO, UTC), `requestId`, `message.id`, `message.model`, `message.usage`.
- `message.usage` keys: `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`, plus others to ignore.
- One API response can appear on several lines with the same `message.id` and the same usage. Count each `message.id` once across all files (a global set). Records without `message.usage` are skipped.
- Input excludes cache: `input_tokens` is separate from the two cache fields.
- No local rate-limit reset data is known. The weekly reset is inferred (see rule 4).

### Codex

- Root: `$CODEX_HOME`, else `~/.codex`. Read `sessions/**/*.jsonl` and `archived_sessions/**/*.jsonl`. About 48 files.
- Usage lines: `type: "event_msg"` with `payload.type: "token_count"`.
- `payload.info.total_token_usage` is cumulative per session file: `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`, `total_tokens`.
- On the one sample, `total_tokens == input_tokens + output_tokens`, and `cached_input_tokens` is inside `input_tokens`. Verify across all records.
- Count the per-file deltas of the cumulative total. A decrease means a new baseline: take the new total as the delta. Do not sum `last_token_usage` across repeated events.
- `payload.rate_limits` (when present): `primary` and `secondary`, each with `used_percent`, `window_minutes` (300 and 10080) and `resets_at` (unix seconds), plus `plan_type`. Use the latest one by record timestamp.

### Grok

- Root: `~/.grok/sessions/<cwd-encoded>/<session-uuid>/`. Six session folders, about 104 files.
- `usage.json` keys: `sessionId`, `updatedAt`, `session` (`inputTokens`, `outputTokens`, `cachedReadTokens`, `cacheCreationTokens`, `reasoningTokens`, `totalTokens`, `modelCalls`, `costUsdTicks`, `turnCount`, `modelUsage`), `turns[]` (`turnNumber`, one string key that is probably a timestamp, plus the same token fields and `mode`).
- `totalTokens == inputTokens + outputTokens`, and `cachedReadTokens` is inside `inputTokens`.
- `events.jsonl` has `turn_started` and `turn_ended` records. There are no `api_request` records locally.
- Ignore `~/.grok/bin` (399 MB of binaries) and `downloads`.

## Rules (fixed; a builder may not change them without writing the change in its return)

1. Rolling windows. Each window is the last `count` buckets, including the current partial bucket. Sub-day buckets sit on the epoch grid. Day buckets sit on local midnight.

   | id | label | bucket | count |
   |---|---|---|---|
   | 5m | 5 min | 1 min | 5 |
   | 15m | 15 min | 1 min | 15 |
   | 30m | 30 min | 5 min | 6 |
   | 1h | 1 hour | 5 min | 12 |
   | 4h | 4 hours | 15 min | 16 |
   | 8h | 8 hours | 30 min | 16 |
   | 1d | 1 day | 1 hour | 24 |
   | 1w | 1 week | 1 local day | 7 |

   An event counts in the bucket that contains its timestamp. The window's `start` is the oldest bucket's start. Its `end` is `now`.

2. Token categories, normalised across providers:
   - `fresh`: new input that was not served from cache. Claude: `input_tokens`. Codex and Grok: `input − cached read − cache write`, floored at 0. The cache-write subtraction assumes that field sits inside input; say so in diagnostics.
   - `cacheWrite`: Claude `cache_creation_input_tokens`; Codex `cache_write_input_tokens`; Grok `cacheCreationTokens`.
   - `cacheRead`: Claude `cache_read_input_tokens`; Codex `cached_input_tokens`; Grok `cachedReadTokens`.
   - `output`: `output_tokens` (Claude, Codex) or `outputTokens` (Grok). Reasoning tokens are already inside output. Do not add them again.
   - `total` = fresh + cacheWrite + cacheRead + output.
   - `excludingCacheReads` = fresh + cacheWrite + output. This is the headline figure in both views.

3. Calendar week: start = the most recent Monday 00:00 local (`--week-start sun` moves it to Sunday), end = now.

4. Rolling weekly reset.
   - Codex (`source: "provider"`): the anchor is `secondary.resets_at − 7 days`, and `resetAt` is `secondary.resets_at`. If `resetAt` is not in the future, set `stale: true` and `active: false`. Tokens are summed from our events in `[anchor, now]`.
   - Claude and Grok (`source: "inferred"`): sort all deduplicated events by time. Start a window at the first event, and start the next window at the first event at or after the previous window's end. The current window is the last one. It is `active` while `now < anchor + 7 days`. If it is not active, report zero tokens and say the next usage starts a new window.
   - Why this method is exact: if no event falls in the seven days after the last event, the next event must start a new window. That makes the chain reproducible from any point after such a gap.

5. Views. Mini tray = the AbovePrompt band, drawn only while pinned. Expanded tray = a pane, opened by "Pop out". Both read the same snapshot.

## Snapshot contract (engine `--json` output; the mod reads only this)

All timestamps are ISO-8601 UTC strings. Token counts are integers.

```
{
  "schema": 1,
  "generatedAt": ISO,
  "weekStart": "mon" | "sun",
  "providers": { "claude": P, "codex": P, "grok": P },
  "errors": [ { "provider": string, "message": string } ]
}

P = {
  "id": "claude" | "codex" | "grok",
  "label": "Claude Code" | "Codex" | "Grok",
  "available": boolean,
  "newestEventAt": ISO | null,
  "windows": [ W × 8, in the order 5m,15m,30m,1h,4h,8h,1d,1w ],
  "weekly": { "rolling": R, "calendar": C },
  "limits": null | { "observedAt": ISO, "stale": boolean, "planType": string | null,
                     "primary": { "usedPercent": number, "windowMinutes": 300, "resetsAt": ISO } | null,
                     "secondary": { "usedPercent": number, "windowMinutes": 10080, "resetsAt": ISO } | null },
  "diagnostics": { "files": n, "bytes": n, "linesRead": n, "usageRecords": n,
                   "duplicatesSkipped": n, "parseErrors": n, "eventsKept": n,
                   "timeSource": "exact" | "approx", "notes": [string] }
}

W = { "id": "5m", "label": "5 min", "bucketMs": 60000, "count": 5,
      "start": ISO, "end": ISO,
      "tokens": { "fresh": n, "cacheWrite": n, "cacheRead": n, "output": n },
      "total": n, "excludingCacheReads": n, "events": n,
      "buckets": [ { "start": ISO, "total": n, "excludingCacheReads": n } × count ] }

R = { "source": "provider" | "inferred", "anchorAt": ISO | null, "resetAt": ISO | null,
      "active": boolean, "stale": boolean,
      "tokens": { ... as W }, "total": n, "excludingCacheReads": n, "events": n }

C = { "startAt": ISO, "endAt": ISO,
      "tokens": { ... as W }, "total": n, "excludingCacheReads": n, "events": n }
```

Unavailable provider: `available: false`, zero windows, a note in `diagnostics.notes`, and an entry in `errors` only if something failed. A missing data root is not an error.

## Engine behaviour

- Incremental index in `<project>\.cache\usage-index.json`, created on first run. For each file, keep the path, size, mtime and the byte offset of the last complete line. Read only appended bytes when the file grew. Reparse the file when it shrank or is new. A corrupt index is rebuilt, with a note in diagnostics.
- Store compact events only: provider, epoch milliseconds, the four token counts, and the Claude dedupe key. Never store message text, prompts, tool inputs, file contents or user paths.
- A malformed line counts toward `parseErrors` and is skipped. An unreadable file adds a note and the run continues.
- Performance targets: a cold run on the current data under 60 s; a warm run with no changes under 3 s. If a target is missed, say so in the return with the measured time.

## Mod behaviour (T2)

- The engine path constant is `C:/Users/azva_/Documents/Repos/Usage Widget/usage-engine.js`. The mod runs `node <that path> --json` through `$.process`, parses stdout, and keeps the last good snapshot if a run fails. It shows the error line when that happens.
- Refresh every 30 seconds through `$.clock`. Also refresh once at `session.start` and on the Refresh button.
- Pinned state lives in `$.store` under `usage-widget.pinned`, default `false`.
- Mini tray (band, pinned only): one row per provider, showing the 5m, 1h, 1d and 1w headline figures (`excludingCacheReads`). Each row shows the rolling reset in local time. Codex's row also shows the weekly used % from `limits.secondary`. Buttons: "Pop out" (opens pane `usage-widget`) and "Unpin".
- Expanded tray (pane `usage-widget`, title "Usage"): per provider, all eight windows with `total`, `excludingCacheReads`, `events` and a text sparkline built from the buckets (▁▂▃▄▅▆▇█, scaled to the largest bucket; all zero gives a flat ▁). Then the rolling and calendar weeks, Codex limits (flagged stale where stale), and a diagnostics footer (generatedAt, files, events, errors). Buttons: "Pin to widgets" or "Unpin" (toggles the stored flag), and "Refresh".
- Command `/usage-widget` (registered with `$.command.register`) opens the pane. Answer it with a `command.run` hook.
- Number format: 1234 → "1.2k", 1234567 → "1.2M", 0 → "0". Times in local time.

## Acceptance

- A1. `node usage-engine.js --diagnostics` exits 0 on the real data and prints, per provider: files, usage records, duplicates skipped, events kept, time range, the eight window totals, both weekly views, and Codex limits.
- A2. `node usage-engine.js --json` matches the contract. The test file includes a `validateSnapshot` check of keys and types.
- A3. `node --test test/` passes. It covers bucket alignment, window sums, dedupe, the Codex delta with a reset to a lower total, the rolling chain across a gap, the calendar week at a Monday boundary, malformed lines, and Grok per-turn sums.
- A4. Cross-checks printed in diagnostics: Codex per-file delta sums equal the last cumulative total; Grok turn sums equal the session totals; Claude duplicates counted.
- A5. The mod (T2) passes `claude plugin validate`, type-checks with `tsc`, and passes `claude plugin test`. Anything that cannot run is listed as NOT verified, with the reason.
- A6. The README covers how to run it, the data sources, the bucket table, both week definitions, the token categories, and a note that this engine has no tray or OS-window surface.

## Constraints

- Privacy: do not print or store message text, prompts, tool inputs or file contents. Do not copy transcripts anywhere.
- Secrets: never open `auth.json`, any `*.lock`, `.env`, `.sandbox*`, `chat_history.jsonl`, `prompt_context.json`, `system_prompt.txt`, `tool_definitions.json`, `*.bak`, `*.tmp`, or anything under `~/.grok/bin`.
- Keep the engine to one file, and keep each builder's diff small.

## Decisions taken without asking (the user can redirect)

- D1. "Tray": there is no tray or OS-window surface. Mini tray = AbovePrompt band, while pinned. Expanded tray = pane, via Pop out. Pin controls the band.
- D2. Headline figure = `excludingCacheReads`. `total` is shown alongside it.
- D3. Week starts Monday, local time.
- D4. Bucket grid as in rule 1.
- D5. Starts unpinned. (Superseded by Amendment 1.)

## Amendment 1 (user, this session)

The user said: the app itself should have the mini tray and the expanded tray, and pinning is for the app. OS-window usage goes in the pane, and the user confirmed that.

This amendment supersedes the tray, pin and button items named below. Everything else in this file stands: the data, the rules, the snapshot contract, the engine, the acceptance list and the constraints.

- Intent: the app owns the mini tray, the expanded tray and pinning. The widget supplies content to two slots. Mini = the band above the prompt (`AbovePrompt`), drawn whenever a snapshot exists. Expanded = the pane `usage-widget`, which is the OS-window usage and the pop-out.
- Out of scope, the OS-window bullet: the widget still makes no tray icon and no separate OS window. The pane is the pop-out.
- Mod behaviour: remove the pin state. The `usage-widget.pinned` key in `$.store`, the 'Pin to widgets' and 'Unpin' buttons, and the mini-tray 'Unpin' button are gone. Do not use `$.store` for pinning.
- Mini tray button: 'Expand' (opens pane `usage-widget` with `$.ui.open`). Before the first snapshot, the band draws nothing.
- Expanded tray buttons: 'Refresh' only.
- D1: superseded. D5: superseded. The app's collapse control (ctrl+x ctrl+a) hides the band.
- A6 (README): replace the note that this engine has no tray or OS-window surface with: 'The app owns the mini and expanded tray and pinning. This widget supplies content: the band above the prompt (mini) and the pane (expanded, also the pop-out).'
