# Task T2-mod

> Amendment 1 in scope.md supersedes the pin items below. The widget keeps no pin state: no `$.store` key, no Pin or Unpin buttons. Mini tray = the band, drawn whenever a snapshot exists, with an Expand button. Expanded tray = the pane, with a Refresh button only. Read scope.md Amendment 1 before you change anything.

Read first: `C:\Users\azva_\Documents\Repos\Usage Widget\.conversation-orchestrator\conversations\usage-widget-1\scope.md`. The "Mod behaviour" section and the snapshot contract are what you build against. Follow it exactly. If this file and scope.md differ, scope.md wins, and say so in your return.

T1 builds the engine in parallel. Until it exists, test against a fixture that matches the snapshot contract. Do not wait for T1.

## Build

The mod lives at `C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget\`. Write these files and no others, unless the plugin-authoring rules require another:

- `.claude-plugin/plugin.json`: `{ "name": "usage-widget", "version": "0.1.0", "description": "Token usage for Claude Code, Codex and Grok: a mini band above the prompt and an expanded pane.", "types": "./types/index.d.ts" }`
- `hooks/hooks.json`: `{ "modules": ["./register.tsx"] }`
- `hooks/register.tsx`: the hooks module. It exports `register: Register`, with `Register` imported from `'claude-code'`.
- `types/index.d.ts`: the contract for each value you declare in `$.state` or an atom (the pinned flag, the view state, the last snapshot, the last error).
- `hooks/fixture-snapshot.ts`: a fixture that matches the snapshot contract in scope.md.
- `hooks/usage-widget.test.tsx`: a test for `claude plugin test`. It renders the band pinned and unpinned, and the pane, from the fixture.

## Read first (plugin-authoring skill)

Skill folder: `C:\Users\azva_\AppData\Local\Temp\claude\bundled-skills\2.1.322\fdfc0f676cc335646a128be7747d7aab\plugin-authoring`

- `examples/band.tsx` and `examples/band-state.d.ts`: the band pattern.
- `examples/pane.tsx`, `examples/pane-state.d.ts` and `examples/pane.test.tsx`: the pane pattern, the state contract and the test pattern.
- `examples/tool-call.ts`: the command and hook pattern.
- `reference.md` in the same folder: `$.process`, `$.clock`, `$.store`, `$.command.register`, `$.ui.open`, `atom`, `read`, `update`, and `ui.render` for `AbovePrompt` and `Pane`.
- `types\claude-code.d.ts` in the same folder: grep for each name you use. Confirm its signature there before you use it. Do not guess an API.

## Behaviour

- Engine path: `C:/Users/azva_/Documents/Repos/Usage Widget/usage-engine.js`, held in one constant. Run it as `node <that path> --json` through `$.process`. Parse stdout as JSON. If a run fails, keep the last good snapshot and show the error line.
- Refresh: every 30 seconds through `$.clock`. Also once at `session.start`, and on the Refresh button.
- Pinned: `$.store` key `usage-widget.pinned`, default `false`.
- Mini tray (`AbovePrompt` band, drawn only while pinned): one row per provider. Each row shows the 5m, 1h, 1d and 1w `excludingCacheReads` figures, and the rolling reset in local time. Codex's row also shows its weekly `usedPercent` from `limits.secondary`. Buttons: "Pop out" (opens pane `usage-widget`) and "Unpin". When not pinned, the band hook calls `next(e)` and draws nothing.
- Expanded tray (pane `usage-widget`, title "Usage"): per provider, all eight windows with `total`, `excludingCacheReads`, `events`, and a sparkline from the buckets (▁▂▃▄▅▆▇█, scaled to the largest bucket; all zero gives a flat ▁). Then the rolling and calendar weeks. Then Codex limits, flagged stale where `stale` is true. Then a footer with `generatedAt`, the file count, the event count and the error count. Buttons: "Pin to widgets" or "Unpin" (toggles the stored flag), and "Refresh".
- Command `/usage-widget`, registered with `$.command.register` in `session.start`. A `command.run` hook answers it with `{ text }` and opens the pane with `$.ui.open({ id: 'usage-widget', title: 'Usage' })`. Check the exact hook output shape in the types before you write it.
- Number format: 1234 → "1.2k", 1234567 → "1.2M", 0 → "0". Times in local time.
- Surfaces: the band is raised on terminal and desktop only (see the `AbovePrompt` doc in the types). The pin state persists either way.

## Do not

- Do not use Node or DOM globals in the module. Everything goes through `$`.
- Do not import anything except `'claude-code'` and the module's own files.
- Do not hard-code any user data. The numbers come from the snapshot.
- Do not write outside the mod folder. Keep the type-check config outside it, in the scratchpad.

## Verify

Run each one and report the result:

1. `claude plugin validate "C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget"` exits 0.
2. Type-check with `tsc`. Put the tsconfig in `C:\Users\azva_\AppData\Local\Temp\claude\f84941fe2b9b1461\a38e37ac-0d16-4226-bc67-717a44b04c35\scratchpad\`, using the header of the types file to set `extends` and `include`. The result must be clean.
3. `claude plugin test "C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget"` passes.

If a command is not available here, mark that check NOT verified and give the reason.

## Return (under 150 words, plain)

- Files written, as absolute paths.
- One line each for validate, tsc and test.
- The exact `$.process` call and the `$.clock` and `$.store` calls you used, with the types line that confirms each.
- NOT verified: anything that needs a live session. The mod loads only after the user answers the enable question.
