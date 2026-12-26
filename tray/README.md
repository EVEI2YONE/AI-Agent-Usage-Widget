# Agent Usage tray popup

A Windows tray icon with a popup that shows the same plan limits and token/cost estimates as the VS Code extension in `vscode/`. It is a single C# file with no NuGet packages and no installs.

## Requirements

- Windows 10 or 11 (the .NET Framework 4 compiler and runtime are built in).
- This repository's `vscode\` folder, next to `tray\`. The popup runs `vscode\scripts\usage.ps1` from it.
- Node.js on PATH, or VS Code in its default install folder (`usage.ps1` falls back to running `Code.exe` as Node).

## Build

```
tray\build.cmd
```

This compiles `tray\AgentUsageTray.cs` with `csc.exe` from `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319` (C# 5) into `tray\AgentUsageTray.exe`. The exe is git-ignored.

## Run

```
tray\AgentUsageTray.exe
```

- The tray icon shows the highest used percent across the fresh windows: green below 75%, amber from 75%, red from 90%. A grey dash means no data. The tooltip lists each provider.
- Left-click the icon to show or hide the popup.
- Right-click the icon for: Show/Hide, Pin on screen, Expand details, Refresh now, Start with Windows, Quit.
- Starting it again shows the running popup instead of a second copy.

Checks without a window or tray icon:

- `tray\AgentUsageTray.exe --selftest` runs one fetch and prints the script's exit code and the provider count. It exits 0 when the output parsed without error.
- `tray\AgentUsageTray.exe --render <out.png> --from <snapshot.json> [--expanded] [--tokens-open] [--light|--dark]` draws the popup at full height into a PNG.

## Popup

- Collapsed (default): one row per provider with its highest used window: name, bar, percent, short window label and reset. Click a row to expand that provider; click it again to collapse it.
- Header buttons: Refresh, Pin, Expand/Collapse all, Close. Hover a button to see its name.
- Expanded: each provider's plan and data age, every window with its detail and reset, and any error. The "Tokens & estimated cost" section (collapsed by default) shows today and the last 7 days, per provider and per model, with the cost assumptions.
- The popup is always on top. Unpinned, it hides when it loses focus or when you press Escape. Pinned, it stays open until you press Close or use the tray menu, and it remembers where you put it.
- Drag anywhere except a button to move it. When the content is taller than 85% of the screen, scroll with the mouse wheel.
- A stale window shows `stale`, never 0%. A failed refresh keeps the last data and shows `Refresh failed: <reason>`.

## Data

Each refresh runs `usage.ps1 --full` (limits), then `usage.ps1 --full --tokens`, hidden, with a 90 second timeout. The popup shows `%USERPROFILE%\.agent-usage\usage.json` at start if it exists, then refreshes every `refreshMinutes`.

## Settings

`%APPDATA%\AgentUsageTray\settings.json`, written when a setting changes. A missing or corrupt file means the defaults.

| Key | Default | Meaning |
|---|---|---|
| `pinned` | `false` | popup pinned on screen |
| `expanded` | `false` | all providers expanded |
| `expandedProviders` | `[]` | providers expanded one at a time |
| `tokensOpen` | `false` | token section open |
| `x`, `y` | unset | saved position of a pinned popup |
| `refreshMinutes` | `5` | refresh interval in minutes, 1 to 1440 |
| `scriptPath` | `..\vscode\scripts\usage.ps1` | usage script, relative to the exe |

## Start with Windows

Right-click the icon and choose Start with Windows to add `AgentUsageTray` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`. Choose it again to remove it. It is off by default.
