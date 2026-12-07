# Overhaul contract (branch `overhaul-fullscreen-ux`)

Goal: a crosshair overlay that stays visible on top of DayZ in **exclusive fullscreen**, with a clean settings UI and
better crosshairs. Owner's machine: Windows 10 19045, one 2560x1440 144 Hz monitor at 100% scaling (96 DPI), DayZ
`Windowed=0`, DayZ started by DZSA Launcher which runs **as admin** (so DayZ_x64.exe is elevated). Electron 45, Node 24,
`koffi` 3 for Win32 calls. Keep `nodeIntegration: true, contextIsolation: false` (local files only).

**No injection, no hooking, no reading game memory.** DayZ runs BattlEye. The overlay must be a separate, external,
click-through window only. `GetAsyncKeyState` polling is allowed, and so are window queries and `SetWindowPos` on OUR window.

## Files and owners (one owner per file; do not edit files you don't own)
| File | Owner |
|---|---|
| `settings.js` (schema, defaults, migrate, normalize, share codes) | orchestrator (read-only for workers) |
| `main.js`, new `win32.js`, `package.json` scripts/build config | worker A (engine) |
| `crosshair-render.js` (new), `index.html` | worker B (renderer) |
| `dashboard.html` (+ optional `dashboard.css`, `dashboard.js`) | worker C (dashboard) |

Workers do not commit. Base commit to diff against: `8b5f475` on `main`.

## Settings
See `settings.js` `DEFAULTS` for every field and comment. Always pass full settings objects through `normalize()`.
Load in browser pages with `<script src="settings.js"></script>` → `window.CrosshairSettings`.

## Renderer API (`crosshair-render.js`, worker B)
Loaded with `<script src="crosshair-render.js"></script>`, exposes `window.CrosshairRender` (and `module.exports`):
- `draw(ctx, settings, { cx, cy, scale = 1 })`: draws the crosshair centred at (cx, cy) in CSS px on a 2D context that is
  already scaled for devicePixelRatio. `scale` lets the dashboard draw a zoomed preview (e.g. 4). Does not clear the canvas.
- `bounds(settings)`: returns the radius in px from the centre that the drawing can reach (for sizing preview canvases).
Lines must be pixel-crisp at scale 1 (snap to device pixels; odd thicknesses centred on a pixel centre).
Outline is drawn under the shape. Draw nothing if `settings.enabled === false`? No: main controls visibility; `draw` always draws.

## IPC (main.js, worker A, is the source of truth)
Overlay window (`index.html`):
- main → overlay `'update-crosshair'`(settings): redraw.
- Overlay window covers exactly one display; draw at the window centre + offsetX/offsetY.

Dashboard (`dashboard.html`):
- `ipcRenderer.invoke('get-settings')` → settings
- `ipcRenderer.send('update-settings', settings)` → main normalises, saves, pushes to overlay (live, on every change; main debounces saving)
- `ipcRenderer.invoke('reset-settings')` → default settings
- `ipcRenderer.invoke('set-toggle-key', accel)` → `{ ok: boolean, error?: string }` (false if Windows refuses the key)
- `ipcRenderer.invoke('get-displays')` → `[{ id: string, label: string, bounds:{x,y,width,height}, primary: boolean }]`
- main → dashboard `'status'` every ~1 s and on change: `{ gameRunning, gameFocused, gameFullscreen, gameElevated, overlayShown, overlayOnTop, reason }`
  - `reason`: short plain-English why the crosshair is hidden or shown, e.g. "Hidden: DayZ is not the active window".
  - `overlayOnTop`: our window is above the game window in z-order (checked with Win32).
- main → dashboard `'settings-changed'`(settings) when settings change outside the dashboard (toggle hotkey, tray).
- `ipcRenderer.invoke('get-share-code')` / settings.js helpers can be used directly in the page instead.

## Fullscreen behaviour (worker A)
1. Find the game window: foreground window's process image name in `settings.gameProcesses` (case-insensitive).
   Process name lookup must work for an **elevated** game from a non-elevated app
   (`OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` + `QueryFullProcessImageNameW` works across integrity levels).
2. Poll ~every 250 ms (cheap). While the game is foreground and the crosshair should show, re-assert our window
   `HWND_TOPMOST` with `SetWindowPos(..., SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE|SWP_SHOWWINDOW)`, and never take focus.
3. Overlay window: transparent, frameless, click-through (`setIgnoreMouseEvents(true)`), `focusable: false`,
   skip taskbar, `setAlwaysOnTop(true, 'screen-saver')`, sized to the target display bounds (do not use `setFullScreen`).
   `showInactive()`, never `show()`/`focus()`. Hiding uses `hide()` or opacity 0. Pick what doesn't flicker or steal focus.
4. `onlyWhenGameFocused`: hide when the game isn't foreground (alt-tab, Discord), show again when it is.
5. `hideWhileAiming`: poll `GetAsyncKeyState` of the aim mouse button ~60 Hz while the game is focused.
6. Status pushed to the dashboard as above. `gameFullscreen` = game window rect equals its monitor rect.
7. Known risk: DayZ on this PC gets a black screen on alt-tab in exclusive fullscreen (an NVIDIA filter issue). The overlay must
   never activate itself or change the game's focus, so it doesn't add to that.

If exclusive fullscreen still hides the overlay on some setups, the dashboard shows a clear fix: in DayZ set Display Mode to
Windowed at full resolution (`Windowed=1` in Documents\DayZ\DayZ.cfg). **Never suggest `Windowed=2` (borderless): it hangs on this PC.**
