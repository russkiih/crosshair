// Win32 helpers for the overlay (window queries + SetWindowPos on OUR window only).
// No hooks, no injection, no reading of game memory (DayZ runs BattlEye).
// Every export is fail-safe: if koffi or a DLL fails to load, `available` is false and the
// functions return null/false instead of throwing, so main.js can fall back to plain Electron calls.

let koffi = null;
let api = null;
let loadError = null;

const HWND_TOPMOST = -1;
const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_NOACTIVATE = 0x0010;
const SWP_SHOWWINDOW = 0x0040;
const GW_HWNDNEXT = 2;
const GW_HWNDPREV = 3;
const MONITOR_DEFAULTTONEAREST = 2;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TOKEN_QUERY = 0x0008;
const TokenElevation = 20;

// Virtual-key codes for the aim buttons in settings.AIM_KEYS
const AIM_VK = { RMB: 0x02, MMB: 0x04, X1: 0x05, X2: 0x06 };

try {
  koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  let advapi32 = null;
  try { advapi32 = koffi.load('advapi32.dll'); } catch { /* elevation check becomes unknown */ }

  // Handles are declared as intptr_t so they come back as plain Numbers (not koffi pointers),
  // which makes comparing HWNDs trivial. On x64 intptr_t is 8 bytes, so nothing is truncated.
  const RECT = koffi.struct('XH_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
  koffi.struct('XH_POINT', { x: 'int32', y: 'int32' });
  const MONITORINFO = koffi.struct('XH_MONITORINFO', {
    cbSize: 'uint32', rcMonitor: RECT, rcWork: RECT, dwFlags: 'uint32'
  });

  api = {
    GetForegroundWindow: user32.func('intptr_t __stdcall GetForegroundWindow()'),
    GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ uint32_t *pid)'),
    GetWindowRect: user32.func('bool __stdcall GetWindowRect(intptr_t hWnd, _Out_ XH_RECT *rect)'),
    MonitorFromWindow: user32.func('intptr_t __stdcall MonitorFromWindow(intptr_t hWnd, uint32_t flags)'),
    GetMonitorInfoW: user32.func('bool __stdcall GetMonitorInfoW(intptr_t hMon, _Inout_ XH_MONITORINFO *info)'),
    SetWindowPos: user32.func('bool __stdcall SetWindowPos(intptr_t hWnd, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)'),
    GetWindow: user32.func('intptr_t __stdcall GetWindow(intptr_t hWnd, uint32_t cmd)'),
    GetAsyncKeyState: user32.func('int16_t __stdcall GetAsyncKeyState(int vKey)'),
    IsIconic: user32.func('bool __stdcall IsIconic(intptr_t hWnd)'),
    IsWindow: user32.func('bool __stdcall IsWindow(intptr_t hWnd)'),
    GetClientRect: user32.func('bool __stdcall GetClientRect(intptr_t hWnd, _Out_ XH_RECT *rect)'),
    ClientToScreen: user32.func('bool __stdcall ClientToScreen(intptr_t hWnd, _Inout_ XH_POINT *pt)'),
    OpenProcess: kernel32.func('intptr_t __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)'),
    CloseHandle: kernel32.func('bool __stdcall CloseHandle(intptr_t h)'),
    QueryFullProcessImageNameW: kernel32.func('bool __stdcall QueryFullProcessImageNameW(intptr_t hProcess, uint32_t flags, void *buf, _Inout_ uint32_t *size)'),
    K32EnumProcesses: kernel32.func('bool __stdcall K32EnumProcesses(void *pids, uint32_t cb, _Out_ uint32_t *needed)'),
    OpenProcessToken: advapi32 ? advapi32.func('bool __stdcall OpenProcessToken(intptr_t hProcess, uint32_t access, _Out_ intptr_t *token)') : null,
    GetTokenInformation: advapi32 ? advapi32.func('bool __stdcall GetTokenInformation(intptr_t token, int cls, void *info, uint32_t len, _Out_ uint32_t *ret)') : null
  };
} catch (err) {
  api = null;
  loadError = err;
}

function num(h) {
  if (h == null) return 0;
  return typeof h === 'bigint' ? Number(h) : Number(h) || 0;
}

// Electron's getNativeWindowHandle() returns a Buffer holding the HWND (8 bytes on x64).
function hwndFromBuffer(buf) {
  if (!buf || !buf.length) return 0;
  return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
}

function safe(fn, fallback) {
  if (!api) return fallback;
  try { return fn(); } catch { return fallback; }
}

function foregroundWindow() { return safe(() => num(api.GetForegroundWindow()), 0); }

function windowPid(hwnd) {
  return safe(() => {
    const out = [0];
    api.GetWindowThreadProcessId(hwnd, out);
    return out[0] || 0;
  }, 0);
}

// Full image path of a process. PROCESS_QUERY_LIMITED_INFORMATION works on elevated processes
// from a non-elevated caller, so this sees DayZ_x64.exe even when DZSA Launcher started it as admin.
function processPath(pid) {
  if (!pid) return null;
  return safe(() => {
    const h = num(api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid));
    if (!h) return null;
    try {
      const buf = Buffer.alloc(1040);
      const size = [520];
      if (!api.QueryFullProcessImageNameW(h, 0, buf, size)) return null;
      return buf.toString('utf16le', 0, size[0] * 2);
    } finally { api.CloseHandle(h); }
  }, null);
}

function baseName(p) { return p ? p.split(/[\\/]/).pop() : null; }
function processName(pid) { return baseName(processPath(pid)); }

// true / false, or null when Windows won't tell us (typical for an elevated process queried
// from a non-elevated app: OpenProcessToken is denied by the token's DACL).
function processElevated(pid) {
  if (!pid || !api || !api.OpenProcessToken) return null;
  return safe(() => {
    const h = num(api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid));
    if (!h) return null;
    try {
      const tok = [0];
      if (!api.OpenProcessToken(h, TOKEN_QUERY, tok) || !num(tok[0])) return null;
      const t = num(tok[0]);
      try {
        const buf = Buffer.alloc(4);
        const ret = [0];
        if (!api.GetTokenInformation(t, TokenElevation, buf, 4, ret)) return null;
        return buf.readUInt32LE(0) !== 0;
      } finally { api.CloseHandle(t); }
    } finally { api.CloseHandle(h); }
  }, null);
}

// All running PIDs (cheap; call every few seconds, not every tick).
function listPids() {
  return safe(() => {
    const max = 4096;
    const buf = Buffer.alloc(max * 4);
    const needed = [0];
    if (!api.K32EnumProcesses(buf, buf.length, needed)) return null;
    const n = Math.min(max, Math.floor(needed[0] / 4));
    const pids = [];
    for (let i = 0; i < n; i++) { const p = buf.readUInt32LE(i * 4); if (p) pids.push(p); }
    return pids;
  }, null);
}

// Is any process with one of these image names running? Returns { pid, name } or null; undefined if unknown.
function findProcess(names) {
  const want = new Set(names.map(n => n.toLowerCase()));
  const pids = listPids();
  if (!pids) return undefined;
  for (const pid of pids) {
    const n = processName(pid);
    if (n && want.has(n.toLowerCase())) return { pid, name: n };
  }
  return null;
}

function toRect(r) { return { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top }; }

function windowRect(hwnd) {
  return safe(() => {
    const r = {};
    if (!api.GetWindowRect(hwnd, r)) return null;
    return toRect(r);
  }, null);
}

// Client area (no title bar / borders) in screen coordinates, physical pixels.
function clientRectOnScreen(hwnd) {
  return safe(() => {
    const r = {};
    if (!api.GetClientRect(hwnd, r)) return null;
    const pt = { x: 0, y: 0 };
    if (!api.ClientToScreen(hwnd, pt)) return null;
    return { x: pt.x, y: pt.y, width: r.right - r.left, height: r.bottom - r.top };
  }, null);
}

function monitorRect(hwnd) {
  return safe(() => {
    const mon = num(api.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST));
    if (!mon) return null;
    const info = { cbSize: koffi.sizeof('XH_MONITORINFO'), rcMonitor: {}, rcWork: {}, dwFlags: 0 };
    if (!api.GetMonitorInfoW(mon, info)) return null;
    return toRect(info.rcMonitor);
  }, null);
}

function isIconic(hwnd) { return safe(() => !!api.IsIconic(hwnd), false); }
function isWindow(hwnd) { return safe(() => !!api.IsWindow(hwnd), false); }

// Put OUR window at the top of the topmost band without activating it.
function setTopmost(hwnd) {
  return safe(() => !!api.SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0,
    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW), false);
}

// Is `ours` above `other` in the z-order? Walks GW_HWNDPREV (towards the top) from `other`.
// Returns null when it can't tell.
function isAbove(ours, other) {
  if (!ours || !other) return null;
  return safe(() => {
    let h = other;
    for (let i = 0; i < 5000; i++) {
      h = num(api.GetWindow(h, GW_HWNDPREV));
      if (!h) return false;
      if (h === ours) return true;
    }
    return null;
  }, null);
}

function keyDown(vk) { return safe(() => (api.GetAsyncKeyState(vk) & 0x8000) !== 0, false); }
function aimHeld(aimKey) { return keyDown(AIM_VK[aimKey] || AIM_VK.RMB); }

module.exports = {
  available: !!api,
  loadError,
  AIM_VK,
  GW_HWNDNEXT,
  hwndFromBuffer,
  foregroundWindow,
  windowPid,
  processPath,
  processName,
  processElevated,
  listPids,
  findProcess,
  windowRect,
  clientRectOnScreen,
  monitorRect,
  isIconic,
  isWindow,
  setTopmost,
  isAbove,
  keyDown,
  aimHeld
};
