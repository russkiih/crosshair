// DayZ Crosshair: main process.
// Overlay window (index.html) + settings dashboard (dashboard.html) + tray + game watcher.
// Contract: docs/CONTRACT.md. Win32 calls live in win32.js (fail-safe; falls back to Electron-only).
//
// Test / debug environment variables (not used in normal runs):
//   CROSSHAIR_TEST_GAME=notepad.exe,powershell.exe  extra process names treated as "the game" (not saved)
//   CROSSHAIR_USER_DATA=C:\some\dir                  use another userData folder (keeps real settings untouched)
//   CROSSHAIR_APPDATA=C:\some\dir                    fake %APPDATA% (tests legacy %APPDATA%\crosshair migration)
//   CROSSHAIR_DEBUG=1                                log state transitions and z-order checks to stdout
//   CROSSHAIR_NO_WIN32=1                             simulate koffi failing to load (Electron-only fallback)
//   CROSSHAIR_TOPMOST_MS=50                          fast topmost re-assert period (0 = off; for before/after tests)
//   CROSSHAIR_EXIT_AFTER=8000                        quit cleanly after N ms (automated test runs)

const { app, BrowserWindow, Tray, Menu, ipcMain, globalShortcut, screen, clipboard } = require('electron');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const S = require('./settings.js');

let win32 = null;
try { if (!process.env.CROSSHAIR_NO_WIN32) win32 = require('./win32.js'); } catch (err) { console.error('win32.js failed to load:', err); }
const HAVE_WIN32 = !!(win32 && win32.available);
if (win32 && !win32.available) console.error('koffi unavailable, using Electron-only topmost:', win32.loadError && win32.loadError.message);

const DEBUG = !!process.env.CROSSHAIR_DEBUG;
const TEST_GAMES = (process.env.CROSSHAIR_TEST_GAME || '').split(',').map(s => s.trim()).filter(Boolean);
const TEST_USER_DATA = !!process.env.CROSSHAIR_USER_DATA;
if (TEST_USER_DATA) app.setPath('userData', path.resolve(process.env.CROSSHAIR_USER_DATA));
if (process.env.CROSSHAIR_APPDATA && !TEST_USER_DATA) { // test: fake %APPDATA% (legacy-settings migration)
  app.setPath('appData', path.resolve(process.env.CROSSHAIR_APPDATA));
  app.setPath('userData', path.join(path.resolve(process.env.CROSSHAIR_APPDATA), 'DayZ Crosshair'));
}
function log(...a) { if (DEBUG) console.log(new Date().toISOString().slice(11, 23), ...a); }

app.setAppUserModelId('com.dayz.crosshair');
app.name = 'DayZ Crosshair';

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let settings = S.normalize({});
let overlay = null;
let overlayHwnd = 0;
let dashboard = null;
let tray = null;
let isQuitting = false;
let registeredKey = null;
let firstRun = false;

// ---------- settings ----------
const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');

// The old app (package name "crosshair") kept its settings in %APPDATA%\crosshair\settings.json.
// We read both files and use whichever was saved last, then save it to the new path.
// The legacy file is only ever read, never written or deleted.
const legacySettingsPath = () => path.join(app.getPath('appData'), 'crosshair', 'settings.json');

function readSettingsFile(p) {
  try {
    const st = fs.statSync(p);
    return { path: p, mtime: st.mtimeMs, data: JSON.parse(fs.readFileSync(p, 'utf8')) };
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not read settings', p, err.message);
    return null;
  }
}

function loadSettings() {
  const candidates = [readSettingsFile(settingsPath())];
  if (!TEST_USER_DATA) candidates.push(readSettingsFile(legacySettingsPath()));
  const found = candidates.filter(Boolean).sort((a, b) => b.mtime - a.mtime);
  if (!found.length) {
    firstRun = !fs.existsSync(settingsPath()) && (TEST_USER_DATA || !fs.existsSync(legacySettingsPath()));
    settings = S.normalize({});
    return;
  }
  const best = found[0];
  settings = S.normalize(best.data);
  log('settings from', best.path, new Date(best.mtime).toISOString());
  if (best.path !== settingsPath()) saveNow(); // migrate to the new location
}

function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    const tmp = settingsPath() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8');
    fs.renameSync(tmp, settingsPath());
  } catch (err) {
    console.error('Failed to save settings:', err.message);
  }
}
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
}

function gameNames() { return [...settings.gameProcesses, ...TEST_GAMES]; }

// Apply a new full settings object. `source` = 'dashboard' | 'hotkey' | 'tray' | 'reset'.
function applySettings(next, source) {
  const prev = settings;
  settings = S.normalize(next);
  if (prev.toggleKey !== settings.toggleKey && !hotkeyPaused) registerToggleKey(settings.toggleKey);
  if (prev.launchAtStartup !== settings.launchAtStartup && !TEST_USER_DATA) applyLoginItem();
  if (prev.display !== settings.display) placeOverlay(true);
  sendOverlay();
  if (source !== 'dashboard') sendDashboard('settings-changed', settings);
  updateTrayMenu();
  saveSoon();
  tick(); // re-evaluate visibility right away (enabled / onlyWhenGameFocused / hideWhileAiming)
}

// ---------- launch at startup ----------
// The Desktop shortcut uses start-hidden.vbs (`npm start` with no console). For login we start
// Electron directly: packaged builds run the exe; dev runs need the app folder as an argument.
function applyLoginItem(onlyIfDifferent) {
  try {
    const opts = { openAtLogin: settings.launchAtStartup };
    if (!app.isPackaged) { opts.path = process.execPath; opts.args = [path.resolve(__dirname)]; }
    if (onlyIfDifferent) {
      const cur = app.getLoginItemSettings({ path: opts.path, args: opts.args });
      if (!!cur.openAtLogin === settings.launchAtStartup) return;
    }
    app.setLoginItemSettings(opts);
  } catch (err) { console.error('setLoginItemSettings failed:', err.message); }
}

// ---------- toggle hotkey ----------
function toggleEnabled(source) {
  applySettings({ ...settings, enabled: !settings.enabled }, source);
  log('toggle ->', settings.enabled ? 'enabled' : 'disabled');
}

// Electron accepts some malformed accelerators silently, so check the shape first.
const MODIFIERS = new Set(['command', 'cmd', 'control', 'ctrl', 'commandorcontrol', 'cmdorctrl', 'alt', 'option', 'altgr', 'shift', 'super', 'meta']);
const NAMED_KEYS = new Set(['plus', 'space', 'tab', 'capslock', 'numlock', 'scrolllock', 'backspace', 'delete', 'insert', 'return', 'enter',
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown', 'escape', 'esc', 'volumeup', 'volumedown', 'volumemute',
  'medianexttrack', 'mediaprevioustrack', 'mediastop', 'mediaplaypause', 'printscreen',
  'num0', 'num1', 'num2', 'num3', 'num4', 'num5', 'num6', 'num7', 'num8', 'num9',
  'numdec', 'numadd', 'numsub', 'nummult', 'numdiv', 'pause']);
function validAccelerator(accel) {
  const parts = accel.split('+');
  if (accel.endsWith('++')) { parts.pop(); parts[parts.length - 1] = '+'; } // "Ctrl++"
  const key = parts.pop();
  if (!key || !parts.every(p => MODIFIERS.has(p.toLowerCase()))) return false;
  const k = key.toLowerCase();
  return /^f([1-9]|1[0-9]|2[0-4])$/.test(k) || NAMED_KEYS.has(k) || /^[a-z0-9]$/.test(k) || /^[)!@#$%^&*(:;+=<,_\-.>?/~`{}[\]|\\'"]$/.test(key);
}

// A global hotkey swallows its key in every app, so without a modifier only allow keys DayZ doesn't use for play.
const SAFE_BARE = new Set(['insert', 'home', 'end', 'pageup', 'pagedown', 'scrolllock', 'printscreen', 'numlock',
  'num0', 'num1', 'num2', 'num3', 'num4', 'num5', 'num6', 'num7', 'num8', 'num9', 'numdec', 'numadd', 'numsub', 'nummult', 'numdiv']);
function safeInGame(accel) {
  const parts = accel.split('+');
  const key = parts.pop().toLowerCase();
  if (parts.some(p => ['ctrl', 'control', 'alt', 'shift', 'commandorcontrol', 'cmdorctrl'].includes(p.toLowerCase()))) return true;
  return /^f([1-9]|1[0-9]|2[0-4])$/.test(key) || SAFE_BARE.has(key);
}

// While the dashboard is capturing a new key, the current toggle shortcut is unregistered so
// pressing it doesn't flip the crosshair (and Windows delivers it to the dashboard).
let hotkeyPaused = false;
function setHotkeyPaused(paused) {
  paused = !!paused;
  if (paused === hotkeyPaused) return;
  hotkeyPaused = paused;
  if (paused) {
    if (registeredKey) { try { globalShortcut.unregister(registeredKey); } catch { } registeredKey = null; }
  } else {
    const r = registerToggleKey(settings.toggleKey);
    if (!r.ok) console.error('Toggle key:', r.error);
  }
  log('hotkey', paused ? 'paused' : 'resumed');
}

// Returns { ok, error? }. Keeps the old key if the new one can't be registered.
function registerToggleKey(accel) {
  if (accel && !validAccelerator(accel)) return { ok: false, error: `"${accel}" is not a valid key` };
  if (accel && !safeInGame(accel)) return { ok: false, error: 'Plain letters, numbers and game keys would stop working in DayZ. Use an F-key, or add Ctrl/Alt/Shift.' };
  const old = registeredKey;
  if (old) { try { globalShortcut.unregister(old); } catch { } registeredKey = null; }
  if (!accel) return { ok: true };
  let ok = false, error;
  try { ok = globalShortcut.register(accel, () => toggleEnabled('hotkey')); }
  catch (err) { error = `"${accel}" can't be used as a hotkey (Electron doesn't support this key)`; }
  if (ok) { registeredKey = accel; return { ok: true }; }
  if (old) { try { if (globalShortcut.register(old, () => toggleEnabled('hotkey'))) registeredKey = old; } catch { } }
  return { ok: false, error: error || `Windows refused "${accel}" (another app may be using it)` };
}

// ---------- overlay window ----------
function targetBounds() {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  let d = null;
  if (settings.display === 'primary') d = primary;
  else if (settings.display === 'game') {
    if (game.rect) {
      // Win32 rects are physical pixels; convert to DIP for Electron.
      let r = game.rect;
      try { r = screen.screenToDipRect(null, r); } catch { }
      d = screen.getDisplayMatching(r);
    }
  } else d = displays.find(x => String(x.id) === settings.display);
  return (d || primary).bounds;
}

function placeOverlay(force) {
  if (!overlay || overlay.isDestroyed()) return;
  const b = targetBounds();
  const cur = overlay.getBounds();
  if (force || cur.x !== b.x || cur.y !== b.y || cur.width !== b.width || cur.height !== b.height) {
    overlay.setBounds(b);
    log('overlay bounds', JSON.stringify(b));
  }
}

function createOverlay() {
  const b = screen.getPrimaryDisplay().bounds;
  overlay = new BrowserWindow({
    ...b,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    thickFrame: false,
    title: 'DayZ Crosshair Overlay',
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false }
  });
  overlay.setIgnoreMouseEvents(true);
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.setSkipTaskbar(true);
  overlay.setMenu(null);
  overlayHwnd = HAVE_WIN32 ? win32.hwndFromBuffer(overlay.getNativeWindowHandle()) : 0;
  overlay.loadFile(path.join(__dirname, 'index.html'));
  overlay.webContents.on('did-finish-load', () => {
    lastCenterJson = undefined; // force a resend to the fresh page
    sendOverlay(); sendVisible(); sendCenter(); ensureOverlayShown();
  });
  overlay.webContents.on('render-process-gone', (_e, d) => {
    console.error('overlay renderer gone:', d.reason);
    if (isQuitting || !overlay || overlay.isDestroyed()) return;
    const now = Date.now();
    overlayCrashes = overlayCrashes.filter(t => now - t < 60000);
    overlayCrashes.push(now);
    if (overlayCrashes.length > 5) { console.error('overlay keeps crashing; not reloading again for now'); return; }
    // Reload the page; did-finish-load resends settings, visibility and centre.
    setTimeout(() => {
      if (overlay && !overlay.isDestroyed()) { log('overlay renderer reload'); overlay.webContents.reload(); }
    }, 300);
  });
  overlay.on('closed', () => { overlay = null; overlayHwnd = 0; overlayReady = false; });
  log('overlay hwnd', overlayHwnd);
}

let overlayCrashes = [];

function sendOverlay() {
  if (overlay && !overlay.isDestroyed()) overlay.webContents.send('update-crosshair', settings);
}

// ---------- dashboard ----------
function createDashboard() {
  dashboard = new BrowserWindow({
    width: 980, height: 720, minWidth: 860, minHeight: 640,
    show: false,
    title: 'DayZ Crosshair',
    backgroundColor: '#0e1014',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: { nodeIntegration: true, contextIsolation: false }
  });
  dashboard.setMenu(null);
  dashboard.loadFile(path.join(__dirname, 'dashboard.html'));
  dashboard.webContents.on('did-finish-load', () => sendDashboard('status', lastStatus));
  dashboard.on('close', e => { if (!isQuitting) { e.preventDefault(); dashboard.hide(); } });
  dashboard.on('hide', () => setHotkeyPaused(false));
  dashboard.on('closed', () => { dashboard = null; setHotkeyPaused(false); });
}

function openDashboard() {
  log('openDashboard');
  if (!dashboard || dashboard.isDestroyed()) createDashboard();
  const showIt = () => { if (dashboard.isMinimized()) dashboard.restore(); dashboard.show(); dashboard.focus(); };
  if (dashboard.webContents.isLoading()) dashboard.once('ready-to-show', showIt); else showIt();
}

function sendDashboard(channel, data) {
  if (dashboard && !dashboard.isDestroyed() && !dashboard.webContents.isLoading()) dashboard.webContents.send(channel, data);
}

// ---------- tray ----------
function createTray() {
  tray = new Tray(path.join(__dirname, 'icon.ico'));
  tray.setToolTip('DayZ Crosshair');
  tray.on('click', openDashboard);
  updateTrayMenu();
}

function updateTrayMenu() {
  if (!tray) return;
  const key = settings.toggleKey ? ` (${settings.toggleKey})` : '';
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Settings', click: openDashboard },
    { label: `${settings.enabled ? 'Hide' : 'Show'} crosshair${key}`, click: () => toggleEnabled('tray') },
    { type: 'separator' },
    { label: 'Quit', click: () => { isQuitting = true; app.quit(); } }
  ]));
}

// ---------- game watcher ----------
const game = {
  running: false, focused: false, fullscreen: null, elevated: null,
  hwnd: 0, pid: 0, rect: null, path: null, fsoDisabled: null,
  center: null // client-area centre in overlay CSS px when the game is windowed, else null
};
let lastCenterJson;
// The overlay window is shown once (showInactive) and then stays shown: hiding/showing a topmost
// window on every alt-tab is what caused churn. Visibility is a flag sent to the page as
// 'overlay-visible', which blanks or draws the canvas.
let overlayReady = false;
let visible = false;        // logical crosshair visibility (status.overlayShown)
let aimHeld = false;
let onTop = null;
let pushedDownPct = null;
let lastReason = '';
let lastStatus = null;
const nameCache = new Map(); // pid -> exe name (foreground lookups)
let aimTimer = null;
let topTimer = null;
// Rolling 5 s of z-order samples, each taken BEFORE we re-assert topmost, so they show
// whether something (the game) pushed us down since the last re-assert.
const zSamples = [];
const Z_WINDOW_MS = 5000;
// How often to re-assert HWND_TOPMOST while the game is focused. CROSSHAIR_TOPMOST_MS is for tests
// (0 = off, only the 250 ms tick re-asserts).
const TOPMOST_MS = process.env.CROSSHAIR_TOPMOST_MS != null ? Number(process.env.CROSSHAIR_TOPMOST_MS) : 0; // GENTLE: off by default (constant re-assert froze DayZ exclusive fullscreen, 2026-12-08)
const TOPMOST_FAST_MS = 16;     // used while something is pushing us down
const FAST_HOLD_MS = 2000;      // stay fast until no push seen for this long
const Z_MIN_SPAN_MS = 1000;     // need >= 1 s ...
const Z_MIN_SAMPLES = 10;       // ... and >= 10 samples before reporting overlayOnTop
let lastPushAt = 0;

function nameOfPid(pid) {
  if (nameCache.has(pid)) return nameCache.get(pid);
  const n = win32.processName(pid);
  if (nameCache.size > 200) nameCache.clear();
  if (n) nameCache.set(pid, n);
  return n;
}

// New game process seen: elevation, exe path, fullscreen-optimizations flag.
function onGameProcess(pid) {
  game.pid = pid;
  game.elevated = win32.processElevated(pid);
  game.path = win32.processPath(pid);
  game.fsoDisabled = null;
  zSamples.length = 0;
  log('game process', pid, game.path, 'elevated', game.elevated);
  if (game.path) checkFso(game.path, pid);
}

// "Disable fullscreen optimizations" (exe Properties > Compatibility) is stored as the
// DISABLEDXMAXIMIZEDWINDOWEDMODE flag under AppCompatFlags\Layers, value name = exe path.
// Read-only `reg query`, once per game launch. true / false / null (couldn't tell).
function checkFso(exePath, pid) {
  const key = 'Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers';
  let pending = 2, found = false, failed = false;
  for (const hive of ['HKCU', 'HKLM']) {
    execFile('reg.exe', ['query', `${hive}\\${key}`, '/v', exePath], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (!err) { if (/DISABLEDXMAXIMIZEDWINDOWEDMODE/i.test(stdout)) found = true; }
      else if (err.code !== 1) failed = true; // exit 1 = value not present
      if (--pending === 0 && game.pid === pid) {
        game.fsoDisabled = found ? true : (failed ? null : false);
        log('fsoDisabled ->', game.fsoDisabled);
        pushStatus();
      }
    });
  }
}

function checkRunning() {
  if (!HAVE_WIN32) return;
  if (game.focused) { game.running = true; return; }
  const r = win32.findProcess(gameNames());
  if (r === undefined) return;
  const was = game.running;
  game.running = !!r;
  if (r) nameCache.delete(r.pid); // a reused PID must not keep a stale name
  if (r && game.pid !== r.pid) onGameProcess(r.pid);
  if (!r) {
    game.pid = 0; game.elevated = null; game.hwnd = 0; game.path = null; game.fsoDisabled = null;
    game.fullscreen = null; game.center = null; sendCenter();
    if (was) nameCache.clear(); // PIDs get reused; forget names once the game is gone
  }
  if (was !== game.running) { log('gameRunning ->', game.running); pushStatus(); }
}

function readForeground() {
  if (!HAVE_WIN32) { game.focused = false; return; }
  const fg = win32.foregroundWindow();
  let focused = false;
  if (fg && fg !== overlayHwnd) {
    const pid = win32.windowPid(fg);
    const name = pid ? nameOfPid(pid) : null;
    const want = gameNames().map(n => n.toLowerCase());
    if (name && want.includes(name.toLowerCase()) && !win32.isIconic(fg)) {
      focused = true;
      if (game.pid !== pid) onGameProcess(pid);
      game.hwnd = fg;
      game.running = true;
      const r = win32.windowRect(fg);
      const m = win32.monitorRect(fg);
      game.rect = r;
      game.fullscreen = !!(r && m && r.x === m.x && r.y === m.y && r.width === m.width && r.height === m.height);
      game.center = game.fullscreen ? null : clientCenter(fg);
      sendCenter();
    }
  }
  if (focused !== game.focused) log('gameFocused ->', focused, 'fg', fg, focused ? JSON.stringify(game.rect) : '');
  game.focused = focused;
}

// Windowed game: centre of its client area (excludes title bar/borders), converted from physical
// screen pixels to DIP and made relative to the overlay window. null when unknown.
function clientCenter(hwnd) {
  const c = win32.clientRectOnScreen(hwnd);
  if (!c || !overlay || overlay.isDestroyed() || c.width <= 0 || c.height <= 0) return null;
  let p = { x: c.x + c.width / 2, y: c.y + c.height / 2 };
  try {
    const tl = screen.screenToDipPoint({ x: c.x, y: c.y });
    const br = screen.screenToDipPoint({ x: c.x + c.width, y: c.y + c.height });
    p = { x: (tl.x + br.x) / 2, y: (tl.y + br.y) / 2 };
  } catch { }
  const b = overlay.getBounds();
  const x = p.x - b.x, y = p.y - b.y;
  if (x < 0 || y < 0 || x > b.width || y > b.height) return null; // game is on another display
  return { x, y };
}

function sendCenter() {
  const json = JSON.stringify(game.center);
  if (json === lastCenterJson) return;
  lastCenterJson = json;
  if (overlay && !overlay.isDestroyed() && !overlay.webContents.isLoading()) {
    overlay.webContents.send('overlay-center', game.center);
    log('overlay-center', json);
  } else lastCenterJson = undefined;
}

function computeVisibility() {
  if (!settings.enabled) return [false, `Hidden: crosshair is turned off (press ${settings.toggleKey || 'the toggle key'})`];
  if (!HAVE_WIN32) return [true, 'Shown: game detection unavailable, showing all the time'];
  if (settings.onlyWhenGameFocused && !game.focused) {
    return [false, game.running ? 'Hidden: DayZ is not the active window' : 'Hidden: DayZ is not running'];
  }
  if (settings.hideWhileAiming && game.focused && aimHeld) return [false, `Hidden: aiming (${settings.aimKey} held)`];
  return [true, game.focused ? 'Shown: on top of DayZ' : 'Shown: always on (not only when DayZ is focused)'];
}

function assertTop() {
  if (!overlay || overlay.isDestroyed() || !overlayReady) return;
  if (HAVE_WIN32 && overlayHwnd) win32.setTopmost(overlayHwnd);
  else { overlay.setAlwaysOnTop(true, 'screen-saver'); overlay.moveTop(); }
}

// First (and only) show of the overlay window, after the page has loaded.
function ensureOverlayShown() {
  if (overlayReady || !overlay || overlay.isDestroyed()) return;
  placeOverlay(false);
  overlay.showInactive();
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlayReady = true;
  assertTop();
  log('overlay window shown (stays shown; visibility via overlay-visible)');
}

function sendVisible() {
  if (overlay && !overlay.isDestroyed()) overlay.webContents.send('overlay-visible', visible);
}

function setVisible(want) {
  if (want === visible) return;
  visible = want;
  sendVisible();
  // Fresh measurement for each shown period (old samples/values are from a different state).
  onTop = null; pushedDownPct = null; zSamples.length = 0;
  if (want) {
    placeOverlay(false); assertTop();
    // one follow-up after the game finished taking focus, then leave the z-order alone
    setTimeout(() => { if (visible && game.focused) assertTop(); }, 1000);
  }
  log('crosshair', want ? 'VISIBLE' : 'BLANK');
}

function sampleZ() {
  if (!(visible && game.focused && HAVE_WIN32 && overlayHwnd && game.hwnd && overlayReady)) return;
  const above = win32.isAbove(overlayHwnd, game.hwnd);
  if (above === null) return;
  const now = Date.now();
  if (!above) lastPushAt = now;
  zSamples.push({ t: now, above });
  while (zSamples.length && now - zSamples[0].t > Z_WINDOW_MS) zSamples.shift();
}

function updateOnTop() {
  let top = null, pct = null;
  if (!visible || !game.focused || !HAVE_WIN32) { zSamples.length = 0; }
  else if (zSamples.length >= Z_MIN_SAMPLES && zSamples[zSamples.length - 1].t - zSamples[0].t >= Z_MIN_SPAN_MS) {
    const down = zSamples.reduce((n, s) => n + (s.above ? 0 : 1), 0);
    pct = Math.round(100 * down / zSamples.length);
    // covered when pushed down >20% of the time; hysteresis (back to on-top at <=10%) stops flapping
    top = onTop === false ? pct <= 10 : pct <= 20;
  }
  if (top !== onTop || pct !== pushedDownPct) {
    if (top !== onTop) log('overlayOnTop ->', top, 'pushedDownPct', pct, 'samples', zSamples.length);
    onTop = top; pushedDownPct = pct;
    updateReason();
    pushStatus();
  }
}

function updateAimPolling() {
  const want = HAVE_WIN32 && settings.hideWhileAiming && game.focused;
  if (want && !aimTimer) {
    aimTimer = setInterval(() => {
      const held = win32.aimHeld(settings.aimKey);
      if (held !== aimHeld) { aimHeld = held; evaluate(); }
    }, 16);
  } else if (!want && aimTimer) {
    clearInterval(aimTimer); aimTimer = null;
    aimHeld = false;
  }
}

// Fast topmost re-assert while the crosshair is visible over the focused game.
function updateTopTimer() {
  const want = HAVE_WIN32 && TOPMOST_MS > 0 && visible && game.focused && overlayReady;
  if (want && !topTimer) {
    // 50 ms normally; 16 ms while the game is pushing us down (and for 2 s after the last push).
    let fast = false;
    const run = () => {
      try { sampleZ(); assertTop(); } catch (err) { console.error('topmost error:', err); }
      const f = Date.now() - lastPushAt < FAST_HOLD_MS;
      if (f !== fast) { fast = f; log('topmost re-assert', f ? `${TOPMOST_FAST_MS} ms (being pushed down)` : `${TOPMOST_MS} ms`); }
      topTimer = setTimeout(run, f ? Math.min(TOPMOST_FAST_MS, TOPMOST_MS) : TOPMOST_MS);
    };
    topTimer = setTimeout(run, TOPMOST_MS);
  } else if (!want && topTimer) {
    clearTimeout(topTimer); topTimer = null;
  }
}

// Visibility + status from current state (no foreground query). Called by the tick and the aim poll.
let baseReason = '';
function evaluate() {
  const [vis, reason] = computeVisibility();
  setVisible(vis);
  updateTopTimer();
  baseReason = reason;
  updateReason();
  if (lastReason !== (lastStatus && lastStatus.reason)) pushStatus();
}

// Final status reason + level ('ok' | 'warn' | 'off'), consistent with overlayOnTop.
let level = 'off';
function updateReason() {
  let reason = baseReason, lv = visible ? 'ok' : 'off';
  if (visible && onTop === false) {
    reason = `Shown, but DayZ is covering the crosshair (${pushedDownPct}% of the time)`;
    lv = 'warn';
  }
  if (reason !== lastReason) log('reason:', reason, `[${lv}]`);
  lastReason = reason; level = lv;
}

function tick() {
  try {
    readForeground();
    updateAimPolling();
    evaluate();
    if (visible && overlayReady) {
      if (settings.display === 'game' && game.focused) placeOverlay(false);
      sampleZ();   // measure only; GENTLE mode re-asserts once per show (setVisible), never every tick
    }
    updateOnTop();
  } catch (err) {
    console.error('tick error:', err);
  }
}

function buildStatus() {
  return {
    gameRunning: HAVE_WIN32 ? game.running : null,
    gameFocused: HAVE_WIN32 ? game.focused : null,
    gameFullscreen: game.running ? game.fullscreen : null, // last known while running
    gameElevated: game.running ? game.elevated : null,
    gamePath: game.running ? game.path : null,
    fsoDisabled: game.running ? game.fsoDisabled : null,
    overlayShown: visible,
    overlayOnTop: onTop,
    pushedDownPct,
    level,
    reason: lastReason
  };
}

function pushStatus() {
  lastStatus = buildStatus();
  sendDashboard('status', lastStatus);
}

// ---------- IPC ----------
function setupIpc() {
  ipcMain.handle('get-settings', () => settings);
  ipcMain.on('update-settings', (_e, next) => {
    if (next && typeof next === 'object') applySettings(next, 'dashboard');
  });
  ipcMain.handle('reset-settings', () => {
    // keep the user's presets; everything else back to defaults
    applySettings({ ...S.DEFAULTS, presets: settings.presets }, 'reset');
    return settings;
  });
  ipcMain.handle('set-toggle-key', (_e, accel) => {
    accel = typeof accel === 'string' ? accel.trim() : '';
    const res = registerToggleKey(accel);
    if (res.ok) {
      hotkeyPaused = false;
      settings = S.normalize({ ...settings, toggleKey: accel });
      saveSoon();
      updateTrayMenu();
      sendDashboard('settings-changed', settings);
      evaluate();
    }
    return res;
  });
  ipcMain.handle('get-displays', () => {
    const primaryId = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d, i) => ({
      id: String(d.id),
      label: `Display ${i + 1}: ${d.size.width}x${d.size.height}${d.id === primaryId ? ' (primary)' : ''}`,
      bounds: d.bounds,
      primary: d.id === primaryId
    }));
  });
  ipcMain.on('pause-hotkey', (_e, paused) => setHotkeyPaused(paused));
  ipcMain.handle('get-status', () => buildStatus());
  ipcMain.handle('copy-text', async (_e, text) => {
    try { await clipboard.writeText(String(text ?? '')); return true; } // may return a Promise in newer Electron
    catch (err) { console.error('copy-text failed:', err.message); return false; }
  });
  ipcMain.handle('get-share-code', () => S.encodeShareCode(settings));
}

// ---------- lifecycle ----------
app.on('second-instance', openDashboard);
app.on('before-quit', () => { isQuitting = true; });
app.on('window-all-closed', () => { /* tray app: keep running */ });
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (saveTimer) saveNow();
});

app.whenReady().then(() => {
  loadSettings();
  if (firstRun) saveNow();
  setupIpc();
  log('ready');
  createOverlay();
  createTray();
  log('tray ok');
  const r = registerToggleKey(settings.toggleKey);
  if (!r.ok) console.error('Toggle key:', r.error);
  log('hotkey', settings.toggleKey, r.ok);
  if (!TEST_USER_DATA && !process.env.CROSSHAIR_APPDATA) applyLoginItem(true); // test runs don't touch the real Run key
  screen.on('display-metrics-changed', () => placeOverlay(true));
  screen.on('display-added', () => placeOverlay(true));
  screen.on('display-removed', () => placeOverlay(true));

  log('win32', HAVE_WIN32 ? 'ok' : 'unavailable', 'games', gameNames().join(','));
  checkRunning();
  setInterval(tick, 250);
  setInterval(checkRunning, 3000);
  setInterval(pushStatus, 1000);
  if (DEBUG) setInterval(() => { if (game.focused) log('z-order: onTop', onTop, 'pushedDownPct', pushedDownPct, 'samples', zSamples.length); }, 1000);
  tick();
  if (firstRun) openDashboard();
  const exitAfter = Number(process.env.CROSSHAIR_EXIT_AFTER);
  if (exitAfter > 0) setTimeout(() => { log('test exit'); isQuitting = true; app.quit(); }, exitAfter);
});
