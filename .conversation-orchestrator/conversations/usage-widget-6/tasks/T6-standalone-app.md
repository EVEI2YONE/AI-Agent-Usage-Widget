# Task T6-standalone-app (run usage-widget-6)

This file is the scope and the instructions for one builder. Follow it exactly. If anything here conflicts with the code or the data, stop and say so in your return.

## Scope

- **Intent:** a standalone Windows app, `UsageWidget.exe`. It shows the token usage from the engine, and it stays on top of every other app while pinned. The user needs the details visible over other applications.
  - **Mini window:** small and draggable, always on top while pinned. One row per provider with the 5m, 1h, 1d and 1w headline figures, plus Codex's weekly used %.
  - **Details window:** resizable, always on top while pinned. Two tabs: **Usage** (the same content as the Claude pane) and **Diagnostics** (the engine's `--diagnostics` text).
  - **Tray icon** with a menu. Pin is on by default.
- **In scope (only these files):**
  - `C:\Users\azva_\Documents\Repos\Usage Widget\app\UsageWidget.cs` (new)
  - `C:\Users\azva_\Documents\Repos\Usage Widget\app\build.cmd` (new)
  - `C:\Users\azva_\Documents\Repos\Usage Widget\README.md`: add one section, "Standalone app", after the "Surfaces" section.
- **Reference only (read, do not change):** the mod's `types\index.d.ts` and `hooks\register.tsx` in `C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget\`. Copy their text formats (`formatCount`, `sparkline`, `windowLine`, `rollingLine`, `calendarLine`, `limitLines`, `footerLine`, `miniLine`) and their JSON field names.
- **Out of scope:** the engine (`usage-engine.js`), the Claude mod (leave it exactly as it is), any file under `~/.claude`, `~/.codex` or `~/.grok`, git, installs, NuGet, network, the registry.
- **Constraints:**
  - Compile with the .NET Framework 4 compiler `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`. References, all in that folder: System.Windows.Forms.dll, System.Drawing.dll, System.Web.Extensions.dll, System.Core.dll. Target `winexe`. No other dependencies.
  - JSON: `System.Web.Script.Serialization.JavaScriptSerializer` with `MaxJsonLength = int.MaxValue`.
  - Engine calls: `System.Diagnostics.Process`, no shell, `CreateNoWindow = true`, stdout and stderr redirected and read asynchronously, a 120-second timeout (kill on timeout). Commands: `<node> "<engine>" --json` and `<node> "<engine>" --diagnostics`. `<node>` is `node` on PATH unless settings say otherwise. `<engine>` is `C:\Users\azva_\Documents\Repos\Usage Widget\usage-engine.js` unless settings say otherwise.
  - Refresh every 30 seconds with a Timer, once at start, and from the Refresh button and the tray item. Never run two refreshes at once.
  - On failure, keep the last good data and show `Refresh failed: <reason>` in the details window and in the mini window footer.
  - Settings file: `%APPDATA%\UsageWidget\settings.json` with `pinned`, `nodePath`, `enginePath`, `miniX`, `miniY`, `detailsX`, `detailsY`, `detailsW`, `detailsH`. Create it with defaults if missing. Write nothing else anywhere.
  - Single instance: a named Mutex. A second start exits quietly.
  - **Pin on top:** `pinned` defaults to true. While true, both windows have `TopMost = true`, so they stay over every other app. Toggle it from the details window's "Pin on top" button and from the tray menu's "Pin on top" item (checked while pinned). Save the change to settings.
  - Closing the mini or the details window hides it. It does not quit. Quit is only in the tray menu.
  - Tray menu: Show mini, Show details, Pin on top, Refresh now, Quit.
  - Mini window: borderless, draggable with the mouse, double-click opens the details window. Save its position.
  - Details window: a Usage tab and a Diagnostics tab. Each tab holds a read-only multi-line text box in Consolas 9 pt. Buttons: Refresh, Pin on top.
  - Privacy: show only engine output. Do not read transcripts or any other file.
- **Acceptance:**
  - A1. `app\build.cmd` builds `app\UsageWidget.exe` with exit 0 and no errors.
  - A2. `UsageWidget.exe --selftest` runs one `--json` call and one `--diagnostics` call. It prints one line per call with the exit code and the byte count. It prints `TopMost mini=<true|false> details=<true|false>` for the default settings. It exits 0, or 1 on any failure. It shows no window.
  - A3. Started normally, the app shows the mini window (pinned, always on top), a tray icon, and no details window. (Not checked by you; the orchestrator checks it.)
  - A4. Only one instance runs.
  - A5. The settings file is created on first run and saved on change.
  - A6. The README section "Standalone app" covers: build, run, the two windows, Pin on top, the tray menu, the 30-second refresh, the settings file, and that `node` must be on PATH.

## Read first

- `C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget\types\index.d.ts`
- `C:\Users\azva_\.claude\dev-mods\a38e37ac-0d16-4226-bc67-717a44b04c35\usage-widget\hooks\register.tsx`
- `C:\Users\azva_\Documents\Repos\Usage Widget\README.md`

## Verify

Run each and report one line for it.

1. `app\build.cmd` exits 0.
2. `app\UsageWidget.exe --selftest` exits 0, and its output has the lines A2 describes.

Do not start the app with its windows and leave it running. The orchestrator launches it and checks the windows.

## Return (under 120 words, plain)

- Files written, as absolute paths.
- The build result and the selftest lines.
- Anything you could not verify.
- Anything you did not do, and why.
