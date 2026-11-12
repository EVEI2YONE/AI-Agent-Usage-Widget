# Task T4-pinned-popup (run usage-widget-4)

This file is the scope and the instructions for one builder. Follow it exactly. If anything here conflicts with what the code or the plugin API shows, stop and say so in your return.

## Scope

- **Intent:** the usage widget can be viewed and pinned on screen.
  - Expand (band) and `/usage-widget` open the pane as a popup: focus on open, and Escape closes it.
  - Pin keeps the pane open on screen and re-opens it at session start. Unpin clears the pin and closes the pane.
  - Minimize closes the pane for now and leaves the pin as it is.
  - The band above the prompt stays the mini view. It is drawn on the terminal and desktop surfaces only; VS Code shows no band, so the pane is the only widget surface there.
  - Pinning is back in the mod, because this build gives mods no app-level pin. The user asked for it.
- **In scope (only these files):**
  - `C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget\hooks\register.tsx`
  - `C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget\hooks\usage-widget.test.tsx`
  - `C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget\types\index.d.ts` (add the pinned value only)
  - The "Surfaces" section of `C:\Users\azva_\Documents\Repos\Usage Widget\README.md` (only that section)
- **Out of scope:** the engine (`usage-engine.js`), `.claude-plugin\plugin.json`, `hooks\hooks.json`, `hooks\fixture-snapshot.ts`, git, installs, network.
- **Constraints:**
  - The stored pin is `$.store` key `usage-widget.pinned`, a boolean, default `false`. Nothing else is stored.
  - Keep the engine path, the 30-second refresh, the `session.start` refresh and the `/usage-widget` command name.
  - Index keys must be strings: use `String(index)`.
  - The mod reloads in the live session as files change. Keep each file valid after every edit.
  - Keep the diff small.
- **Acceptance:**
  - A1. The band is unchanged: one `Text` line and an Expand button, drawn only when a snapshot exists. Expand opens the pane as a popup: `$.ui.open({ id: 'usage-widget', title: 'Usage', focus: true, closeOnEscape: true })`.
  - A2. `/usage-widget` opens the same popup.
  - A3. Pane buttons: when unpinned, `Refresh`, `Pin`, `Minimize`. When pinned, `Refresh`, `Unpin`, `Minimize`.
  - A4. Pin: `$.store.set('usage-widget.pinned', true)`, then `$.ui.open({ id, title })` with no `focus` and no `closeOnEscape`. That re-open clears the Escape close. The pane then shows Unpin.
  - A5. Unpin: `$.store.set('usage-widget.pinned', false)`, then `$.ui.close({ id: 'usage-widget' })`. The pane then shows Pin.
  - A6. Minimize: `$.ui.close({ id: 'usage-widget' })` only. The stored pin is unchanged.
  - A7. `session.start`: read the stored pin. If it is `true`, call `$.ui.open({ id, title })` with no focus and no `closeOnEscape`. The pinned state the pane reads must match the store.
  - A8. Tests cover A1 to A7. The old "no pin state" test is removed, because it asserted no `$.store` calls at all. Replace it with a test of the new behaviour.
  - A9. The README "Surfaces" section says: Expand and `/usage-widget` open a popup that Escape closes; Pin keeps it on screen across sessions; Unpin closes it; Minimize closes it for now; the band is drawn on terminal and desktop only; the surface decides placement (docked beside the transcript, or inline above the prompt), so the pane is not a floating window.

## Read first

- The current `register.tsx`, `usage-widget.test.tsx` and `types\index.d.ts` in the mod folder.
- `$.ui.open` and its arguments: `C:/Users/azva_/AppData/Local/Temp/claude/bundled-skills/2.1.322/fdfc0f676cc335646a128be7747d7aab/plugin-authoring/types/claude-code.d.ts`, around lines 2551 to 2575 (open) and 7913 to 7975 (`PaneOpenArgs`: `focus`, `closeOnEscape`, `holdToasts`). Read the remark that says each open sets `closeOnEscape` anew.
- `$.store`: grep the types for `store.get` and `store.set` and confirm their signatures.
- The testing API the existing tests import (`claude-code/testing`). Confirm how to record `ui.open`, `ui.close` and `store.set` calls, and how to press a Button by key.

## Verify

Run each check and report one line for it.

1. `claude plugin test "C:/Users/azva_/.claude/dev-mods/a38e37ac-0d16-4226-bc67-717a44b04c35/usage-widget"`: all tests pass.
2. `node "C:/Users/azva_/AppData/Local/Temp/claude/f84941fe2b9b1461/a38e37ac-0d16-4226-bc67-717a44b04c35/scratchpad/tsc-check.cjs" "C:/Users/azva_/AppData/Local/Temp/claude/f84941fe2b9b1461/a38e37ac-0d16-4226-bc67-717a44b04c35/scratchpad/tsconfig.json"`: 0 diagnostics.
3. `claude plugin validate "C:/Users/azva_/.claude/dev-mods/a38e37ac-0d16-4226-bc67-717a44b04c35/usage-widget"`: passes. The author and plugin-directory warnings were already there and are expected.

## Return (under 120 words, plain)

- Files changed, as absolute paths.
- The three check results, one line each.
- Any part of the plugin API you could not confirm, and what you did instead.
- Anything you did not do, and why.
