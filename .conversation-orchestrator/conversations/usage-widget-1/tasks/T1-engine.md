# Task T1-engine

Read first: `C:\Users\azva_\Documents\Repos\Usage Widget\.conversation-orchestrator\conversations\usage-widget-1\scope.md`. It holds the scope, the data facts, the rules and the snapshot contract. Follow it exactly. If this file and scope.md differ, scope.md wins, and say so in your return.

## Build

1. `C:\Users\azva_\Documents\Repos\Usage Widget\usage-engine.js`. One file, Node 18 or newer, no dependencies. CLI:
   - `node usage-engine.js --json [--now <ISO>] [--week-start mon|sun] [--cache <path>]` prints the snapshot JSON from scope.md to stdout.
   - `node usage-engine.js --diagnostics [same options]` prints a plain-text report: per provider, the data roots (names only, such as `~/.claude`, never full user paths), files, bytes, lines, usage records, duplicates skipped, parse errors, events kept and the time range. Then per window: start, end, total, excludingCacheReads and events. Then the rolling and calendar weeks, Codex limits with staleness, the cross-checks (A4), and the notes. Keep it under 120 lines.
   - Exit 0 unless the program itself crashes. Provider problems go into `errors`, never into the exit code.
2. Incremental index, as scope.md "Engine behaviour" describes.
3. `C:\Users\azva_\Documents\Repos\Usage Widget\test\usage-engine.test.js` (node:test), with fixtures in `test\fixtures\`. Cover the list in A3. Pin the clock with `--now` or an injected `now` argument.
4. `C:\Users\azva_\Documents\Repos\Usage Widget\README.md` covering A6.

## Verify before you code (print counts and key names only)

- Claude: count records that share a `message.id` on the real data, and confirm the usage object repeats across them. Report both numbers.
- Codex: check that `total_tokens == input_tokens + output_tokens` on every `token_count` record. Report the number of mismatches.
- Grok: find the timestamp key on `turns[]` entries. Print the key names and the value type only, never the content. If there is no per-turn time, use the `turn_ended` times in `events.jsonl`, matched by turn number. If neither works, use `updatedAt` and set `timeSource: "approx"`.

## Run on the real data

- Delete `.cache` in the project folder. Time a cold `--diagnostics` run. Then time a warm run.
- Paste the diagnostics output in your return, trimmed to 60 lines.

## Do not

- Do not print or store message text, prompts, tool inputs or file contents.
- Do not open `auth.json`, any `*.lock`, `chat_history.jsonl`, `prompt_context.json`, `system_prompt.txt`, `tool_definitions.json`, `*.bak`, `*.tmp`, or anything under `~/.grok/bin`.
- Do not change anything under `~/.claude`, `~/.codex` or `~/.grok`.
- Do not touch the mod folder under `C:\Users\azva_\.claude\dev-mods\`. T2 owns it.
- No git, no installs, no network.

## Return (under 150 words, plain)

- Files written, as absolute paths.
- Diagnostics numbers per provider: events kept, duplicates skipped, the 1h and 1w totals, the rolling reset for Claude and Grok, and Codex's weekly `usedPercent` and `resetsAt`.
- Cold and warm run times.
- Verified: what ran and passed. NOT verified: what did not run, and why.
- Any deviation from scope.md, and why.
