// DayZ Crosshair: main process.
// Overlay window (index.html) + settings dashboard (dashboard.html) + tray + game watcher.
// Contract: docs/CONTRACT.md. Win32 calls live in win32.js (fail-safe; falls back to Electron-only).
//
// Test / debug environment variables (not used in normal runs):
//   CROSSHAIR_TEST_GAME=notepad.exe,powershell.exe  extra process names treated as "the game" (not saved)
//   CROSSHAIR_USER_DATA=C:\some\dir                  use another userData folder (keeps real settings untouched)
//   CROSSHAIR_DEBUG=1                                log state transitions and z-order checks to stdout
//   CROSSHAIR_NO_WIN32=1                             simulate koffi failing to load (Electron-only fallback)
//   CROSSHAIR_EXIT_AFTER=8000                        quit cleanly after N ms (automated test runs)

const { app, BrowserWindow, Tray, Menu, ipcMain, globalShortcut, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const S = require('./settings.js');

let win32 = null;
try { if (!process.env.CROSSHAIR_NO_WIN32) win32 = require('./win32.js'); } catch (err) { console.error('win32.js failed to load:', err); }
const HAVE_WIN32 = !!(win32 && win32.available);
if (win32 && !win32.available) console.error('koffi unavailable, using Electron-only topmost:', win32.loadError && win32.loadError.message);

const DEBUG = !!process.env.CROSSHAIR_DEBUG;
const TEST_GAMES = (process.env.CROSSHAIR_TEST_GAME || '').split(',').map(s => s.trim()).filter(Boolean);
if (process.env.CROSSHAIR_USER_DATA) app.setPath('userData', path.resolve(process.env.CROSSHAIR_USER_DATA));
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

function loadSettings() {
  try {
    if (fs.existsSync(settingsPath())) {
      settings = S.normalize(JSON.parse(fs.readFileSync(settingsPath(), 'utf8')));
    } else {
      firstRun = true;
      settings = S.normalize({});
    }
  } catch (err) {
    console.error('Failed to load settings, using defaults:', err.message);
    settings = S.normalize({});
  }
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
  if (prev.toggleKey !== settings.toggleKey) registerToggleKey(settings.toggleKey);
  if (prev.launchAtStartup !== settings.launchAtStartup) applyLoginItem();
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
function applyLoginItem() {
  try {
    const opts = { openAtLogin: settings.launchAtStartup };
    if (!app.isPackaged) { opts.path = process.execPath; opts.args = [path.resolve(__dirname)]; }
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
  'numdec', 'numadd', 'numsub', 'nummult', 'numdiv']);
function validAccelerator(accel) {
  const parts = accel.split('+');
  if (accel.endsWith('++')) { parts.pop(); parts[parts.length - 1] = '+'; } // "Ctrl++"
  const key = parts.pop();
  if (!key || !parts.every(p => MODIFIERS.has(p.toLowerCase()))) return false;
  const k = key.toLowerCase();
  return /^f([1-9]|1[0-9]|2[0-4])$/.test(k) || NAMED_KEYS.has(k) || /^[a-z0-9]$/.test(k) || /^[)!@#$%^&*(:;+=<,_\-.>?/~`{}[\]|\\'"]$/.test(key);
}

// Returns { ok, error? }. Keeps the old key if the new one can't be registered.
function registerToggleKey(accel) {
  if (accel && !validAccelerator(accel)) return { ok: false, error: `"${accel}" is not a valid key` };
  const old = registeredKey;
  if (old) { try { globalShortcut.unregister(old); } catch { } registeredKey = null; }
  if (!accel) return { ok: true };
  let ok = false, error;
  try { ok = globalShortcut.register(accel, () => toggleEnabled('hotkey')); }
  catch (err) { error = err.message; }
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
  overlay.webContents.on('did-finish-load', sendOverlay);
  overlay.webContents.on('render-process-gone', (_e, d) => console.error('overlay renderer gone:', d.reason));
  overlay.on('closed', () => { overlay = null; overlayHwnd = 0; });
  log('overlay hwnd', overlayHwnd);
}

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
  dashboard.on('closed', () => { dashboard = null; });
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
  running: false, focused: false, fullscreen: false, elevated: null,
  hwnd: 0, pid: 0, rect: null
};
let shown = false;          // overlay currently showing (our own state; changed only on transitions)
let aimHeld = false;
let onTop = null;
let lastReason = '';
let lastStatus = null;
const nameCache = new Map(); // pid -> exe name (foreground lookups)
let aimTimer = null;

function nameOfPid(pid) {
  if (nameCache.has(pid)) return nameCache.get(pid);
  const n = win32.processName(pid);
  if (nameCache.size > 200) nameCache.clear();
  if (n) nameCache.set(pid, n);
  return n;
}

function checkRunning() {
  if (!HAVE_WIN32) return;
  if (game.focused) { game.running = true; return; }
  const r = win32.findProcess(gameNames());
  if (r === undefined) return;
  const was = game.running;
  game.running = !!r;
  if (r && (!game.pid || game.pid !== r.pid)) { game.pid = r.pid; game.elevated = win32.processElevated(r.pid); }
  if (!r) { game.pid = 0; game.elevated = null; game.hwnd = 0; }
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
      if (game.pid !== pid) { game.pid = pid; game.elevated = win32.processElevated(pid); }
      game.hwnd = fg;
      game.running = true;
      const r = win32.windowRect(fg);
      const m = win32.monitorRect(fg);
      game.rect = r;
      game.fullscreen = !!(r && m && r.x === m.x && r.y === m.y && r.width === m.width && r.height === m.height);
    }
  }
  if (focused !== game.focused) log('gameFocused ->', focused, 'fg', fg, focused ? JSON.stringify(game.rect) : '');
  game.focused = focused;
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
  if (!overlay || overlay.isDestroyed()) return;
  if (HAVE_WIN32 && overlayHwnd) win32.setTopmost(overlayHwnd);
  else { overlay.setAlwaysOnTop(true, 'screen-saver'); overlay.moveTop(); }
}

function setShown(want) {
  if (!overlay || overlay.isDestroyed() || want === shown) return;
  shown = want;
  if (want) {
    placeOverlay(false);
    overlay.showInactive();
    overlay.setAlwaysOnTop(true, 'screen-saver');
    assertTop();
  } else {
    overlay.hide();
  }
  log('overlay', want ? 'SHOW' : 'HIDE');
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
    if (aimHeld) { aimHeld = false; }
  }
}

// Visibility + status from current state (no foreground query). Called by the tick and the aim poll.
function evaluate() {
  const [vis, reason] = computeVisibility();
  setShown(vis);
  if (reason !== lastReason) log('reason:', reason);
  lastReason = reason;
  if (reason !== (lastStatus && lastStatus.reason)) pushStatus();
}

function tick() {
  try {
    readForeground();
    updateAimPolling();
    evaluate();
    if (shown) {
      if (settings.display === 'game' && game.focused) placeOverlay(false);
      assertTop(); // re-assert HWND_TOPMOST every tick while visible (cheap, no activation)
    }
    // null = can't tell / no game window to compare with
    const top = !shown ? false : (game.focused && HAVE_WIN32 ? win32.isAbove(overlayHwnd, game.hwnd) : null);
    if (top !== onTop) { onTop = top; log('overlayOnTop ->', top); pushStatus(); }
  } catch (err) {
    console.error('tick error:', err);
  }
}

function buildStatus() {
  return {
    gameRunning: HAVE_WIN32 ? game.running : null,
    gameFocused: HAVE_WIN32 ? game.focused : null,
    gameFullscreen: game.focused ? game.fullscreen : null,
    gameElevated: game.running ? game.elevated : null,
    overlayShown: shown,
    overlayOnTop: onTop,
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
  ipcMain.handle('get-status', () => buildStatus());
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
  if (!process.env.CROSSHAIR_USER_DATA) applyLoginItem(); // test runs don't touch the real Run key
  screen.on('display-metrics-changed', () => placeOverlay(true));
  screen.on('display-added', () => placeOverlay(true));
  screen.on('display-removed', () => placeOverlay(true));

  log('win32', HAVE_WIN32 ? 'ok' : 'unavailable', 'games', gameNames().join(','));
  checkRunning();
  setInterval(tick, 250);
  setInterval(checkRunning, 3000);
  setInterval(pushStatus, 1000);
  tick();
  if (firstRun) openDashboard();
  const exitAfter = Number(process.env.CROSSHAIR_EXIT_AFTER);
  if (exitAfter > 0) setTimeout(() => { log('test exit'); isQuitting = true; app.quit(); }, exitAfter);
});
