// Shared settings schema: defaults, limits, migration and normalisation.
// Used by main.js (load/save), index.html (overlay) and dashboard.html (UI).
// Owned by the orchestrator. Workers: do not change field names; ask instead.

const STYLES = ['dot', 'cross', 'cross_dot', 't_shape', 'circle', 'dot_circle', 'chevron', 'square'];

const DEFAULTS = {
  version: 2,

  // Shape
  style: 'cross_dot',
  color: '#00FF66',       // #RRGGBB
  opacity: 100,           // 0-100 (main shape)
  dotSize: 4,             // px, diameter of centre dot (same parity as thickness stays crisp)
  length: 7,              // px, length of each cross arm / chevron arm
  thickness: 2,           // px, line / ring thickness
  gap: 3,                 // px, empty space from centre to start of each arm
  radius: 8,              // px, circle / square half-size

  // Outline (dark edge so the crosshair reads on snow, sky and grass)
  outline: true,
  outlineColor: '#000000',
  outlineThickness: 1,    // px, 0-4
  outlineOpacity: 80,     // 0-100

  // Placement
  offsetX: 0,             // px, nudge from screen centre (-100..100)
  offsetY: 0,
  display: 'game',        // 'game' = monitor the game is on, 'primary', or a display id (number as string)

  // Behaviour
  enabled: true,          // master on/off (toggled by toggleKey)
  toggleKey: 'F8',        // Electron accelerator
  onlyWhenGameFocused: true, // hide the crosshair while the game is not the foreground window
  gameProcesses: ['DayZ_x64.exe'],
  hideWhileAiming: false, // hide while aimKey is held (aiming down sights)
  aimKey: 'RMB',          // 'RMB' | 'MMB' | 'X1' | 'X2'
  launchAtStartup: false,

  // User presets: [{ name: string, settings: {shape/outline/placement fields only} }]
  presets: []
};

const LIMITS = {
  opacity: [0, 100], dotSize: [1, 20], length: [1, 60], thickness: [1, 10], gap: [0, 40], radius: [2, 60],
  outlineThickness: [0, 4], outlineOpacity: [0, 100], offsetX: [-100, 100], offsetY: [-100, 100]
};

// Fields that belong to a preset (look + placement, not behaviour)
const PRESET_FIELDS = ['style', 'color', 'opacity', 'dotSize', 'length', 'thickness', 'gap', 'radius',
  'outline', 'outlineColor', 'outlineThickness', 'outlineOpacity', 'offsetX', 'offsetY'];

const AIM_KEYS = ['RMB', 'MMB', 'X1', 'X2'];

function clamp(n, [lo, hi], fallback) {
  n = Number(n);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

function isHex(c) { return typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c); }

// Turn v1 settings ({color,size,thickness,opacity,style,toggleKey}) into v2
function migrate(raw) {
  if (!raw || typeof raw !== 'object') return {};
  // v1 files have no version and use 'size'; anything else is treated as (partial) v2
  if (raw.version >= 2 || !('size' in raw)) return raw;
  const out = {};
  if (isHex(raw.color)) out.color = raw.color;
  if (raw.opacity != null) out.opacity = raw.opacity;
  if (raw.thickness != null) out.thickness = raw.thickness;
  if (raw.toggleKey) out.toggleKey = raw.toggleKey;
  const size = Number(raw.size) || 4;
  const style = raw.style === 'dot_cross' ? 'dot_circle' : raw.style;
  if (STYLES.includes(style)) out.style = style;
  out.dotSize = size;
  out.length = size * 2;   // v1 drew arms of total length size*4 with no gap
  out.gap = 0;
  out.radius = Math.round(size * 1.5);
  // v1 had a soft dark shadow; a thin half-strength outline keeps it readable on snow
  out.outline = true;
  out.outlineThickness = 1;
  out.outlineOpacity = 50;
  return out;
}

function normalize(raw) {
  const m = migrate(raw);
  const s = { ...DEFAULTS, ...m, version: 2 };
  if (!STYLES.includes(s.style)) s.style = DEFAULTS.style;
  if (!isHex(s.color)) s.color = DEFAULTS.color;
  if (!isHex(s.outlineColor)) s.outlineColor = DEFAULTS.outlineColor;
  for (const k of Object.keys(LIMITS)) s[k] = clamp(s[k], LIMITS[k], DEFAULTS[k]);
  for (const k of ['outline', 'enabled', 'onlyWhenGameFocused', 'hideWhileAiming', 'launchAtStartup']) s[k] = Boolean(s[k]);
  if (typeof s.toggleKey !== 'string') s.toggleKey = DEFAULTS.toggleKey;
  if (!AIM_KEYS.includes(s.aimKey)) s.aimKey = DEFAULTS.aimKey;
  if (typeof s.display !== 'string') s.display = String(s.display ?? 'game');
  if (!Array.isArray(s.gameProcesses) || !s.gameProcesses.length) s.gameProcesses = [...DEFAULTS.gameProcesses];
  s.gameProcesses = s.gameProcesses.filter(p => typeof p === 'string' && p.trim()).map(p => p.trim());
  if (!Array.isArray(s.presets)) s.presets = [];
  s.presets = s.presets
    .filter(p => p && typeof p.name === 'string' && p.settings && typeof p.settings === 'object')
    .slice(0, 50)
    .map(p => ({ name: p.name.slice(0, 40), settings: pickPreset({ ...DEFAULTS, ...p.settings }) }));
  return s;
}

function pickPreset(s) {
  const o = {};
  for (const k of PRESET_FIELDS) o[k] = s[k];
  return o;
}

// Short shareable code for a look (base64 of the preset fields as JSON)
function encodeShareCode(s) {
  const json = JSON.stringify(pickPreset(s));
  return 'DZX1-' + (typeof Buffer !== 'undefined' ? Buffer.from(json).toString('base64') : btoa(json));
}
function decodeShareCode(code) {
  if (typeof code !== 'string' || !code.startsWith('DZX1-')) return null;
  try {
    const b = code.slice(5).trim();
    const json = typeof Buffer !== 'undefined' ? Buffer.from(b, 'base64').toString('utf8') : atob(b);
    const obj = JSON.parse(json);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (!PRESET_FIELDS.some(k => k in obj)) return null;
    return pickPreset(normalize({ ...DEFAULTS, ...obj, version: 2 }));
  } catch { return null; }
}

const api = { STYLES, DEFAULTS, LIMITS, PRESET_FIELDS, AIM_KEYS, normalize, migrate, pickPreset, encodeShareCode, decodeShareCode };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof window !== 'undefined') window.CrosshairSettings = api;
