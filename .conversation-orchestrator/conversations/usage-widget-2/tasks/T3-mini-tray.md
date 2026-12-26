# Task T3-mini-tray (run usage-widget-2)

This file is the scope and the instructions for one builder. Follow it exactly. If anything here conflicts with what the code shows, stop and say so in your return.

## Scope

- **Intent:** a little mini-tray. The band above the prompt shows one compact line, the 1h headline figure per provider, plus an Expand button. The expanded pane keeps its content and gets two buttons, Refresh and Minimize. Minimize closes the pane and leaves the mini tray in place. Exiting to the app-level tray is the app's job: this build's plugin API has no tray surface, so the mod cannot reach it.
- **In scope (the only files you may change):**
  - `C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget\hooks\register.tsx`
  - `C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget\hooks\usage-widget.test.tsx`
  - The "Surfaces" section of `C:\Users\azva_\Documents\Repos\Usage Widget\README.md` (only that section).
- **Out of scope:** the engine (`usage-engine.js`), the snapshot contract, `types\index.d.ts` (no new state is needed), `.claude-plugin\plugin.json`, `hooks\hooks.json`, `hooks\fixture-snapshot.ts`, any pin state, any `$.store` use, any tray or window API, git, installs, network.
- **Constraints:**
  - Keep the engine path, the 30-second refresh, the `session.start` refresh, the `/usage-widget` command, and the `$.process` call exactly as they are.
  - Index keys must be strings: use `String(index)`.
  - The mod reloads in the user's live session as its files change. Keep each file valid after every edit.
  - Keep the diff small.
- **Acceptance:**
  - A1. With a snapshot, the band draws one `Text` line and one Expand button. Without a snapshot, it draws nothing (`return next(e)`).
  - A2. The pane draws its content with exactly two buttons, Refresh and Minimize. Minimize's `onPress` calls `$.ui.close({ id: PANE_ID })`. The pane has no Expand button.
  - A3. The tests are updated to match A1 and A2. The no-pin test still passes.
  - A4. Type-check, tests and validate all pass (see Verify).
  - A5. The README "Surfaces" section says that Minimize closes the pane and leaves the band, and that the app-level tray belongs to the app.

## Read first

- The current `register.tsx` and `usage-widget.test.tsx` in the mod folder.
- `$.ui.close`: in `C:/Users/azva_/AppData/Local/Temp/claude/bundled-skills/2.1.322/fdfc0f676cc335646a128be7747d7aab/plugin-authoring/types/claude-code.d.ts`, around lines 2575–2590 and 7877–7915. The doc example there is `onPress: () => $.ui.close({ id: "clock" })`. Confirm the signature before you use it.
- The testing API the existing tests import. Grep the types for `press` or `click` to see whether a test can press a Button.

## Changes

1. **Band** (`on('ui.render', { component: 'AbovePrompt' }, ...)`). When a snapshot exists:
   - draw one `Text` line: `Usage (1h): Claude <n> · Codex <n> · Grok <n>`. Each number is the provider's `1h` window `excludingCacheReads`, formatted with `formatCount`. An unavailable provider reads `<label> n/a`.
   - draw one `Button` labelled `Expand`, with the same `onPress` as now (it opens the pane).
   - Remove the per-provider rows and the error line from the band. Errors show in the pane only.
   - When no snapshot exists, `return next(e)`, as now.
   - Remove `bandLine` and any helper that only it used, so no dead code is left.
2. **Pane** (`on('ui.render', { component: 'Pane', requestId: PANE_ID }, ...)`). Keep the content. Replace the single Refresh button with two buttons:
   - `key="refresh"`, label `Refresh`, as now.
   - `key="minimize"`, label `Minimize`, with `onPress={() => { void $.ui.close({ id: PANE_ID }) }}`.
3. **Command and refresh.** The `/usage-widget` command opens the pane, as now. The refresh logic does not change.

## Tests (`usage-widget.test.tsx`)

- Update the band test: one compact line containing `Usage (1h)`, Claude, Codex and Grok values, plus an Expand button. Keep the "nothing before a snapshot" test.
- Update the pane test: Refresh and Minimize are present, and no Expand button is in the pane. Its name should say so.
- Keep the no-pin test as it is.
- If the testing API can press a Button, add one test that presses Minimize and asserts that `$.ui.close` was called with `{ id: 'usage-widget' }`. If it cannot press buttons, do not invent an API. Say in your return that this part is NOT verified.

## README (Surfaces section only)

Add one sentence: Minimize closes the pane and leaves the band above the prompt. Returning to an app-level tray belongs to the app; this build gives mods no tray API.

## Do not

- Do not add pin state, `$.store` calls or pin buttons.
- Do not touch the engine, the types file, the manifest or `hooks.json`, unless a type error forces a change. If one does, say so in your return.
- Do not open or change any file under `~/.claude`, `~/.codex` or `~/.grok`.
- No git, no installs, no network.

## Verify

Run each check and report one line for it.

1. `claude plugin test "C:/Users/azva_/.claude/dev-mods/a38e37ac-0d16-4226-bc67-717a44b04c35/usage-widget"`: all tests pass.
2. `node "C:/Users/azva_/AppData/Local/Temp/claude/f84941fe2b9b1461/a38e37ac-0d16-4226-bc67-717a44b04c35/scratchpad/tsc-check.cjs" "C:/Users/azva_/AppData/Local/Temp/claude/f84941fe2b9b1461/a38e37ac-0d16-4226-bc67-717a44b04c35/scratchpad/tsconfig.json"`: 0 diagnostics.
3. `claude plugin validate "C:/Users/azva_/.claude/dev-mods/a38e37ac-0d16-4226-bc67-717a44b04c35/usage-widget"`: passes. The author warning and the plugin-directory warnings were already there and are expected.

## Return (under 120 words, plain)

- Files changed, as absolute paths.
- The three check results, one line each.
- Whether a Button press test was possible, and if not, what was not verified.
- Anything you did not do, and why.
