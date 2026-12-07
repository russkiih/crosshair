# DayZ Crosshair (russkiih/crosshair)

Electron overlay that draws a crosshair over DayZ (exclusive fullscreen supported). Windows only in practice.

- Run: `npm start` (Desktop shortcut "DayZ Crosshair" → `start-hidden.vbs` → `npm start`, no console).
- Files: `main.js` + `win32.js` (windows, z-order, game detection via koffi), `index.html` + `crosshair-render.js`
  (overlay drawing), `dashboard.html` (settings UI), `settings.js` (schema, defaults, migration; shared by all).
- Settings live in `%APPDATA%\DayZ Crosshair\settings.json` (Electron userData); v1 files are migrated by `settings.js`.
- Contract between parts: `docs/CONTRACT.md`.

## Rules
- External overlay only. No DLL injection, hooks, or game memory reads: DayZ runs BattlEye.
- The overlay window never takes focus (`showInactive`, `focusable: false`, `SWP_NOACTIVATE`).
- Never suggest DayZ `Windowed=2`: it hangs on the owner's PC. Fallback is `Windowed=1`.
- Owner works in the terminal only (no VS Code).

## Ops hub
Global ops repo `russkiih/ops`, local clone `D:\CODE\ops` (`C:\Users\john\code\ops` is a junction to it).
Read `learnings/agents.md` there for swarm/supervisor rules ("swarm super N"), and add a dated learning there after
any swarm run on this repo. Relays (Firebase/GCP/GitHub/Stripe): `gh workflow run <relay>.yml -R russkiih/ops`.
