// Dashboard (settings window). See docs/CONTRACT.md for the IPC it uses.
'use strict';

(function () {
  const CS = window.CrosshairSettings;
  const { DEFAULTS, LIMITS, STYLES, PRESET_FIELDS, normalize, pickPreset, encodeShareCode, decodeShareCode } = CS;

  let ipcRenderer = null;
  let clipboard = null;
  try { ({ ipcRenderer, clipboard } = require('electron')); } catch { /* opened outside Electron */ }

  const $ = (id) => document.getElementById(id);
  const R = () => (window.CrosshairRender && typeof window.CrosshairRender.draw === 'function') ? window.CrosshairRender : null;

  let S = normalize({});       // current settings
  let status = null;           // last status from main
  let displays = [];
  let backdrop = 'snow';
  let helpOpen = false;        // help box expanded
  let helpAutoDone = '';       // problem kind ('fso' | 'covered') the help was last auto-opened for

  // ---------- Static data ----------
  const STYLE_LABELS = {
    dot: 'Dot', cross: 'Cross', cross_dot: 'Cross + dot', t_shape: 'T-shape',
    circle: 'Circle', dot_circle: 'Circle + dot', chevron: 'Chevron', square: 'Square'
  };
  // Shape sliders that matter for each style
  const STYLE_FIELDS = {
    dot: ['dotSize'],
    cross: ['length', 'thickness', 'gap'],
    cross_dot: ['dotSize', 'length', 'thickness', 'gap'],
    t_shape: ['length', 'thickness', 'gap'],
    circle: ['radius', 'thickness'],
    dot_circle: ['dotSize', 'radius', 'thickness'],
    chevron: ['length', 'thickness'],
    square: ['radius', 'thickness']
  };
  const FIELD_LABELS = {
    dotSize: 'Dot size', length: 'Arm length', thickness: 'Thickness', gap: 'Centre gap', radius: 'Radius',
    opacity: 'Opacity', outlineThickness: 'Thickness', outlineOpacity: 'Opacity', offsetX: 'Left / right', offsetY: 'Up / down'
  };
  const UNITS = { opacity: '%', outlineOpacity: '%' };
  const SWATCHES = [
    ['#00FF66', 'Green'], ['#00FFFF', 'Cyan'], ['#FFFF00', 'Yellow'],
    ['#FF00FF', 'Magenta'], ['#FF3030', 'Red'], ['#FFFFFF', 'White']
  ];
  const look = (o) => ({ ...pickPreset(DEFAULTS), ...o });
  const BUILTINS = [
    { name: 'Classic green cross', s: look({ style: 'cross', color: '#00FF66', length: 7, thickness: 2, gap: 3 }) },
    { name: 'Tiny dot', s: look({ style: 'dot', color: '#00FFFF', dotSize: 2, outlineThickness: 1 }) },
    { name: 'Circle dot', s: look({ style: 'dot_circle', color: '#00FF66', dotSize: 2, radius: 8, thickness: 1 }) },
    { name: 'Snow-proof magenta', s: look({ style: 'cross_dot', color: '#FF00FF', length: 6, thickness: 2, gap: 3, dotSize: 2, outlineThickness: 2, outlineOpacity: 100 }) },
    { name: 'Chevron', s: look({ style: 'chevron', color: '#FFFF00', length: 8, thickness: 2 }) }
  ];
  const LOOK_FIELDS_NO_POS = PRESET_FIELDS.filter(k => k !== 'offsetX' && k !== 'offsetY');

  // ---------- Sending ----------
  function commit(patch, { redrawTiles = false, rebuildShape = false } = {}) {
    S = normalize({ ...S, ...patch });
    if (ipcRenderer) ipcRenderer.send('update-settings', S);
    syncUI({ redrawTiles, rebuildShape });
  }

  // ---------- Canvas helpers ----------
  function sizeCanvas(cv, w, h) {
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(w * dpr), H = Math.round(h * dpr);
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }

  function drawCrosshair(ctx, s, cx, cy, scale) {
    const r = R();
    if (!r) return false;
    try { r.draw(ctx, s, { cx, cy, scale }); return true; }
    catch (e) { console.warn('CrosshairRender.draw failed', e); return false; }
  }
  function boundsOf(s) {
    const r = R();
    if (r && typeof r.bounds === 'function') { try { return Number(r.bounds(s)) || 12; } catch { /* fall through */ } }
    return Math.max(s.dotSize / 2, s.gap + s.length, s.radius + s.thickness) + (s.outline ? s.outlineThickness : 0);
  }

  // Seeded random so backdrops look the same every frame
  function rng(seed) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }; }

  const bgCache = new Map();
  function getBackdrop(type, w, h) {
    const dpr = window.devicePixelRatio || 1;
    const key = `${type}:${w}x${h}@${dpr}`;
    if (bgCache.has(key)) return bgCache.get(key);
    const cv = document.createElement('canvas');
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    paintBackdrop(g, type, w, h);
    bgCache.clear();
    bgCache.set(key, cv);
    return cv;
  }

  function noise(g, w, h, rand, alpha, light) {
    const n = Math.round(w * h / 9);
    for (let i = 0; i < n; i++) {
      const v = rand();
      g.fillStyle = light ? `rgba(255,255,255,${alpha * v})` : `rgba(0,0,0,${alpha * v})`;
      g.fillRect(rand() * w, rand() * h, 1, 1);
    }
  }
  function treeline(g, w, y, h, color, rand, density) {
    g.fillStyle = color;
    g.beginPath();
    g.moveTo(0, y + h);
    let x = 0;
    while (x < w) {
      const tw = 6 + rand() * 14 * density, th = h * (0.35 + rand() * 0.65);
      g.lineTo(x, y + h - th * 0.2);
      g.lineTo(x + tw / 2, y + h - th);
      g.lineTo(x + tw, y + h - th * 0.2);
      x += tw * (0.6 + rand() * 0.4);
    }
    g.lineTo(w, y + h); g.closePath(); g.fill();
  }

  function paintBackdrop(g, type, w, h) {
    const rand = rng(1234);
    let grd;
    if (type === 'snow') {
      grd = g.createLinearGradient(0, 0, 0, h);
      grd.addColorStop(0, '#c9d3dc'); grd.addColorStop(0.42, '#e3e8ec'); grd.addColorStop(0.47, '#f3f5f7'); grd.addColorStop(1, '#fbfcfd');
      g.fillStyle = grd; g.fillRect(0, 0, w, h);
      treeline(g, w, h * 0.30, h * 0.15, 'rgba(120,132,140,0.55)', rand, 1);
      treeline(g, w, h * 0.36, h * 0.10, 'rgba(84,96,104,0.55)', rand, 0.7);
      g.fillStyle = '#f7f9fa'; g.fillRect(0, h * 0.455, w, h);
      // drifts
      for (let i = 0; i < 6; i++) {
        const y = h * (0.55 + rand() * 0.4), x = rand() * w;
        const rg = g.createRadialGradient(x, y, 2, x, y, w * 0.4);
        rg.addColorStop(0, 'rgba(200,212,222,0.35)'); rg.addColorStop(1, 'rgba(200,212,222,0)');
        g.fillStyle = rg; g.fillRect(0, 0, w, h);
      }
      noise(g, w, h, rand, 0.06, false);
    } else if (type === 'forest') {
      grd = g.createLinearGradient(0, 0, 0, h);
      grd.addColorStop(0, '#5d6b4f'); grd.addColorStop(0.5, '#3b4a30'); grd.addColorStop(1, '#2a3320');
      g.fillStyle = grd; g.fillRect(0, 0, w, h);
      for (let i = 0; i < 70; i++) {
        const x = rand() * w, y = rand() * h, r = 10 + rand() * 46;
        const tone = rand();
        const c = tone < 0.33 ? '78,96,58' : tone < 0.66 ? '44,60,34' : '104,112,72';
        const rg = g.createRadialGradient(x, y, 0, x, y, r);
        rg.addColorStop(0, `rgba(${c},0.75)`); rg.addColorStop(1, `rgba(${c},0)`);
        g.fillStyle = rg; g.fillRect(x - r, y - r, r * 2, r * 2);
      }
      for (let i = 0; i < 14; i++) {
        const x = rand() * w, tw = 3 + rand() * 7;
        g.fillStyle = `rgba(${40 + rand() * 30},${34 + rand() * 20},${26 + rand() * 14},0.8)`;
        g.fillRect(x, 0, tw, h);
      }
      noise(g, w, h, rand, 0.18, false);
      noise(g, w, h, rand, 0.06, true);
    } else if (type === 'night') {
      grd = g.createLinearGradient(0, 0, 0, h);
      grd.addColorStop(0, '#060912'); grd.addColorStop(0.55, '#0d1424'); grd.addColorStop(1, '#05070b');
      g.fillStyle = grd; g.fillRect(0, 0, w, h);
      for (let i = 0; i < 90; i++) {
        g.fillStyle = `rgba(220,228,255,${0.15 + rand() * 0.5})`;
        g.fillRect(rand() * w, rand() * h * 0.5, 1, 1);
      }
      treeline(g, w, h * 0.46, h * 0.14, '#03050a', rand, 1);
      g.fillStyle = '#04060a'; g.fillRect(0, h * 0.6 - 1, w, h);
      noise(g, w, h, rand, 0.05, true);
    } else { // sky
      grd = g.createLinearGradient(0, 0, 0, h);
      grd.addColorStop(0, '#4d7fb8'); grd.addColorStop(0.6, '#8fb6dc'); grd.addColorStop(1, '#c6dcef');
      g.fillStyle = grd; g.fillRect(0, 0, w, h);
      for (let i = 0; i < 9; i++) {
        const cx = rand() * w, cy = h * (0.1 + rand() * 0.7), sc = 0.6 + rand();
        for (let j = 0; j < 7; j++) {
          const x = cx + (rand() - 0.5) * 90 * sc, y = cy + (rand() - 0.5) * 22 * sc, r = (16 + rand() * 26) * sc;
          const rg = g.createRadialGradient(x, y, 0, x, y, r);
          rg.addColorStop(0, 'rgba(255,255,255,0.85)'); rg.addColorStop(1, 'rgba(255,255,255,0)');
          g.fillStyle = rg; g.fillRect(x - r, y - r, r * 2, r * 2);
        }
      }
    }
  }

  // ---------- Preview ----------
  const stage = $('stage'), pv = $('preview'), zv = $('zoom');
  const ZOOM = 6, ZOOM_SRC = 18, ZOOM_PX = ZOOM * ZOOM_SRC; // 108 CSS px
  let pvW = 0, pvH = 0, rafId = 0;

  function scheduleDraw() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => { rafId = 0; drawPreview(); });
  }

  function drawPreview() {
    const rect = stage.getBoundingClientRect();
    pvW = Math.max(2, Math.floor(rect.width - 2)); pvH = Math.max(2, Math.floor(rect.height - 2));
    const ctx = sizeCanvas(pv, pvW, pvH);
    ctx.clearRect(0, 0, pvW, pvH);
    ctx.drawImage(getBackdrop(backdrop, pvW, pvH), 0, 0, pvW, pvH);
    // Screen centre. CrosshairRender.draw adds offsetX/offsetY itself, so pass the true centre.
    const bx = Math.round(pvW / 2), by = Math.round(pvH / 2);
    if (S.offsetX || S.offsetY) {
      // faint marker for true screen centre
      const mx = bx + 0.5, my = by + 0.5;
      ctx.strokeStyle = backdrop === 'snow' || backdrop === 'sky' ? 'rgba(0,0,0,0.45)' : 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(mx - 4, my); ctx.lineTo(mx + 5, my); ctx.moveTo(mx, my - 4); ctx.lineTo(mx, my + 5); ctx.stroke();
    }
    const ok = drawCrosshair(ctx, S, bx, by, 1);
    if (!ok) {
      ctx.fillStyle = 'rgba(10,12,16,0.75)';
      ctx.fillRect(pvW / 2 - 130, pvH / 2 - 18, 260, 36);
      ctx.fillStyle = '#e6e8ec'; ctx.font = '12px "Segoe UI", sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('Preview unavailable (renderer not loaded)', pvW / 2, pvH / 2);
    }
    drawZoom(bx + S.offsetX, by + S.offsetY);
    // Keep the pixel inset in the corner away from the crosshair so an offset never hides under it
    const zb = zv.parentElement;
    zb.classList.toggle('left', S.offsetX > 0);
    zb.classList.toggle('top', S.offsetY > 0);
  }

  function drawZoom(cx, cy) {
    const zctx = sizeCanvas(zv, ZOOM_PX, ZOOM_PX);
    const dpr = window.devicePixelRatio || 1;
    zctx.imageSmoothingEnabled = false;
    zctx.fillStyle = '#000'; zctx.fillRect(0, 0, ZOOM_PX, ZOOM_PX);
    // Sample real device pixels around the crosshair centre from the preview canvas
    const srcPx = ZOOM_SRC; // device pixels shown
    const sx = Math.round(cx * dpr) - srcPx / 2, sy = Math.round(cy * dpr) - srcPx / 2;
    zctx.drawImage(pv, sx, sy, srcPx, srcPx, 0, 0, ZOOM_PX, ZOOM_PX);
    // pixel grid
    zctx.strokeStyle = 'rgba(128,128,128,0.22)';
    zctx.lineWidth = 1 / dpr;
    zctx.beginPath();
    for (let i = 1; i < srcPx; i++) {
      const p = i * ZOOM_PX / srcPx;
      zctx.moveTo(p, 0); zctx.lineTo(p, ZOOM_PX); zctx.moveTo(0, p); zctx.lineTo(ZOOM_PX, p);
    }
    zctx.stroke();
  }

  new ResizeObserver(scheduleDraw).observe(stage);
  window.addEventListener('resize', scheduleDraw);

  // ---------- Style tiles ----------
  const tileCanvases = {};
  function buildStyles() {
    const box = $('styles');
    box.innerHTML = '';
    for (const st of STYLES) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'tile'; b.dataset.style = st;
      b.setAttribute('aria-pressed', 'false');
      b.title = STYLE_LABELS[st] || st;
      const cv = document.createElement('canvas');
      cv.setAttribute('aria-hidden', 'true');
      const lbl = document.createElement('span');
      lbl.textContent = STYLE_LABELS[st] || st;
      b.append(cv, lbl);
      b.addEventListener('click', () => commit({ style: st }, { rebuildShape: true }));
      box.appendChild(b);
      tileCanvases[st] = cv;
    }
  }
  // Tiles use a fixed, readable geometry and the current colour/outline
  function tileLook(style) {
    return normalize({
      ...DEFAULTS, style, color: S.color, opacity: Math.max(S.opacity, 60),
      outline: S.outline, outlineColor: S.outlineColor, outlineThickness: Math.min(S.outlineThickness, 1), outlineOpacity: S.outlineOpacity,
      dotSize: 4, length: 7, thickness: 2, gap: 3, radius: 9, offsetX: 0, offsetY: 0
    });
  }
  function drawTiles() {
    for (const st of STYLES) {
      const cv = tileCanvases[st];
      if (!cv) continue;
      const ctx = sizeCanvas(cv, 44, 44);
      ctx.clearRect(0, 0, 44, 44);
      if (!drawCrosshair(ctx, tileLook(st), 22, 22, 1)) {
        ctx.fillStyle = S.color; ctx.font = '600 10px "Segoe UI", sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(st.slice(0, 3).toUpperCase(), 22, 22);
      }
    }
  }
  function chipIcon(s) {
    const cv = document.createElement('canvas');
    cv.setAttribute('aria-hidden', 'true');
    const ctx = sizeCanvas(cv, 20, 20);
    const b = boundsOf({ ...S, ...s, offsetX: 0, offsetY: 0 });
    const scale = b > 9 ? Math.max(0.3, 9 / b) : 1;
    if (!drawCrosshair(ctx, { ...S, ...s, offsetX: 0, offsetY: 0 }, 10, 10, scale)) {
      ctx.fillStyle = s.color; ctx.beginPath(); ctx.arc(10, 10, 3, 0, Math.PI * 2); ctx.fill();
    }
    return cv;
  }

  // ---------- Slider fields ----------
  const fieldEls = {}; // key -> { range, num }
  function makeField(key, { nudge = false } = {}) {
    const [lo, hi] = LIMITS[key];
    const row = document.createElement('div');
    row.className = 'field' + (nudge ? ' with-nudge' : '');
    const id = 'f_' + key;
    const label = document.createElement('label');
    label.htmlFor = id; label.textContent = FIELD_LABELS[key] || key;
    const range = document.createElement('input');
    range.type = 'range'; range.min = lo; range.max = hi; range.step = 1; range.id = id;
    const num = document.createElement('input');
    num.type = 'number'; num.min = lo; num.max = hi; num.step = 1; num.className = 'num';
    num.setAttribute('aria-label', (FIELD_LABELS[key] || key) + ' value');
    const wrap = document.createElement('div'); wrap.className = 'num-wrap';
    if (nudge) {
      const minus = document.createElement('button');
      minus.type = 'button'; minus.className = 'nudge'; minus.textContent = '−';
      minus.setAttribute('aria-label', (key === 'offsetX' ? 'Move left' : 'Move up') + ' 1 pixel');
      const plus = document.createElement('button');
      plus.type = 'button'; plus.className = 'nudge'; plus.textContent = '+';
      plus.setAttribute('aria-label', (key === 'offsetX' ? 'Move right' : 'Move down') + ' 1 pixel');
      minus.addEventListener('click', () => commit({ [key]: S[key] - 1 }));
      plus.addEventListener('click', () => commit({ [key]: S[key] + 1 }));
      wrap.append(minus, num, plus);
    } else {
      const unit = document.createElement('span'); unit.className = 'unit'; unit.textContent = UNITS[key] || 'px';
      wrap.append(num, unit);
    }
    range.addEventListener('input', () => commit({ [key]: Number(range.value) }, { redrawTiles: isTileKey(key) }));
    const fromNum = (final) => {
      if (num.value === '' || num.value === '-') { if (final) num.value = S[key]; return; }
      const v = Number(num.value);
      if (!Number.isFinite(v)) return;
      commit({ [key]: v }, { redrawTiles: isTileKey(key) });
      if (final) num.value = S[key];
    };
    num.addEventListener('input', () => fromNum(false));
    num.addEventListener('change', () => fromNum(true));
    num.addEventListener('blur', () => { num.value = S[key]; });
    row.append(label, range, wrap);
    fieldEls[key] = { range, num };
    return row;
  }
  const isTileKey = (k) => k === 'opacity' || k === 'outlineOpacity';

  function setField(key) {
    const f = fieldEls[key];
    if (!f) return;
    const [lo, hi] = LIMITS[key];
    const v = S[key];
    if (Number(f.range.value) !== v) f.range.value = v;
    f.range.style.setProperty('--p', ((v - lo) / (hi - lo) * 100) + '%');
    if (document.activeElement !== f.num && Number(f.num.value) !== v) f.num.value = v;
    else if (document.activeElement !== f.num) f.num.value = v;
  }

  let shapeFor = null;
  function buildShapeFields() {
    if (shapeFor === S.style) return;
    shapeFor = S.style;
    const box = $('shapeFields');
    for (const k of ['dotSize', 'length', 'thickness', 'gap', 'radius']) delete fieldEls[k];
    box.innerHTML = '';
    for (const k of STYLE_FIELDS[S.style] || []) {
      const row = makeField(k);
      if (k === 'radius' && S.style === 'square') row.querySelector('label').textContent = 'Size';
      box.appendChild(row);
    }
  }

  function buildColour() {
    const row = $('swatches');
    for (const [hex, name] of SWATCHES) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'swatch'; b.style.background = hex; b.dataset.hex = hex;
      b.title = name; b.setAttribute('aria-label', name); b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => commit({ color: hex }, { redrawTiles: true }));
      row.appendChild(b);
    }
    const sep = document.createElement('span'); sep.className = 'swatch-sep'; sep.setAttribute('aria-hidden', 'true');
    const pick = document.createElement('span'); pick.className = 'color-pick';
    pick.innerHTML = '<input type="color" id="colorPick" aria-label="Custom colour" title="Custom colour">' +
      '<input type="text" id="colorHex" class="hex" maxlength="7" spellcheck="false" aria-label="Colour hex code">';
    row.append(sep, pick);
    $('colourFields').appendChild(makeField('opacity'));
    $('colorPick').addEventListener('input', (e) => commit({ color: e.target.value.toUpperCase() }, { redrawTiles: true }));
    bindHex($('colorHex'), 'color');
  }

  function bindHex(input, key) {
    const apply = (final) => {
      let v = input.value.trim();
      if (v && v[0] !== '#') v = '#' + v;
      if (/^#[0-9a-fA-F]{6}$/.test(v)) commit({ [key]: v.toUpperCase() }, { redrawTiles: true });
      else if (final) input.value = S[key];
    };
    input.addEventListener('input', () => apply(false));
    input.addEventListener('change', () => apply(true));
    input.addEventListener('blur', () => { input.value = S[key]; });
  }

  function buildOutline() {
    const box = $('outlineFields');
    const line = document.createElement('div'); line.className = 'color-line';
    line.innerHTML = '<label for="outlineHex">Colour</label><span class="color-pick">' +
      '<input type="color" id="outlinePick" aria-label="Outline colour">' +
      '<input type="text" id="outlineHex" class="hex" maxlength="7" spellcheck="false">' +
      '<button type="button" class="btn btn-ghost btn-sm" data-oc="#000000">Black</button>' +
      '<button type="button" class="btn btn-ghost btn-sm" data-oc="#FFFFFF">White</button></span>';
    box.appendChild(line);
    box.appendChild(makeField('outlineThickness'));
    box.appendChild(makeField('outlineOpacity'));
    $('outlinePick').addEventListener('input', (e) => commit({ outlineColor: e.target.value.toUpperCase() }, { redrawTiles: true }));
    bindHex($('outlineHex'), 'outlineColor');
    line.querySelectorAll('[data-oc]').forEach(b => b.addEventListener('click', () => commit({ outlineColor: b.dataset.oc }, { redrawTiles: true })));
    $('outline').addEventListener('change', (e) => commit({ outline: e.target.checked }, { redrawTiles: true }));
  }

  function buildPosition() {
    const box = $('positionFields');
    box.appendChild(makeField('offsetX', { nudge: true }));
    box.appendChild(makeField('offsetY', { nudge: true }));
    $('centre').addEventListener('click', () => commit({ offsetX: 0, offsetY: 0 }));
  }

  // ---------- Presets ----------
  function matches(look, fields) { return fields.every(k => look[k] === S[k]); }

  function renderPresets() {
    // Remember which chip had keyboard focus so rebuilding doesn't drop it
    const ae = document.activeElement;
    const all = () => [...document.querySelectorAll('#builtins button, #userPresets button')];
    const focusIdx = ae && ae.closest && ae.closest('#builtins, #userPresets') ? all().indexOf(ae) : -1;
    const bi = $('builtins');
    bi.innerHTML = '';
    for (const p of BUILTINS) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'chip' + (matches(p.s, LOOK_FIELDS_NO_POS) ? ' active' : '');
      b.append(chipIcon(p.s), document.createTextNode(p.name));
      b.addEventListener('click', () => {
        const patch = { ...p.s }; delete patch.offsetX; delete patch.offsetY; // keep the user's position
        commit(patch, { redrawTiles: true, rebuildShape: true });
      });
      bi.appendChild(b);
    }
    const up = $('userPresets');
    up.innerHTML = '';
    S.presets.forEach((p, i) => {
      const wrap = document.createElement('span');
      wrap.className = 'chip-wrap' + (matches(p.settings, PRESET_FIELDS) ? ' active' : '');
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'chip'; b.title = 'Apply ' + p.name;
      b.append(chipIcon(p.settings), document.createTextNode(p.name));
      b.addEventListener('click', () => commit({ ...p.settings }, { redrawTiles: true, rebuildShape: true }));
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'chip-del'; del.textContent = '×';
      del.setAttribute('aria-label', 'Delete look ' + p.name); del.title = 'Delete';
      del.addEventListener('click', () => {
        const presets = S.presets.filter((_, j) => j !== i);
        commit({ presets });
        flash('Deleted "' + p.name + '"');
      });
      wrap.append(b, del);
      up.appendChild(wrap);
    });
    if (focusIdx >= 0) { const list = all(); const el = list[Math.min(focusIdx, list.length - 1)]; if (el) el.focus(); }
  }

  $('saveForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('presetName').value.trim().slice(0, 40);
    if (!name) { flash('Type a name first', true); $('presetName').focus(); return; }
    const presets = S.presets.filter(p => p.name.toLowerCase() !== name.toLowerCase());
    if (presets.length >= 50) { flash('You can keep up to 50 looks. Delete one first.', true); return; }
    presets.push({ name, settings: pickPreset(S) });
    commit({ presets });
    $('presetName').value = '';
    flash('Saved "' + name + '"');
  });

  let flashTimer = 0;
  function flash(text, isError) {
    const m = $('shareMsg');
    m.textContent = text;
    m.classList.toggle('error', !!isError);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { m.textContent = ''; }, 3500);
  }

  // Copy through main (contract: invoke('copy-text')); fall back to Electron/Web clipboard in older builds
  async function copyText(text) {
    if (ipcRenderer) {
      try { if (await ipcRenderer.invoke('copy-text', text)) return; } catch { /* handler missing: fall back */ }
    }
    if (clipboard) { clipboard.writeText(text); return; }
    await navigator.clipboard.writeText(text);
  }

  $('copyCode').addEventListener('click', async () => {
    const code = encodeShareCode(S);
    try {
      await copyText(code);
      flash('Share code copied. Paste it to a friend.');
    } catch {
      $('importCode').value = code;
      flash('Could not reach the clipboard. The code is in the box.', true);
    }
  });
  $('importForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = $('importCode').value.trim();
    if (!code) { flash('Paste a code that starts with DZX1-', true); return; }
    const look = decodeShareCode(code);
    if (!look) {
      flash(/^DZX1-/i.test(code) ? 'That code is damaged or incomplete. Copy the whole code and try again.' : 'That isn\u2019t a share code. It should start with DZX1-', true);
      return;
    }
    commit({ ...look }, { redrawTiles: true, rebuildShape: true });
    $('importCode').value = '';
    flash('Look imported.');
  });

  // ---------- Behaviour ----------
  const KEY_MAP = {
    Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
    Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Space: 'Space', Tab: 'Tab',
    Insert: 'Insert', Delete: 'Delete', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Backspace: 'Backspace', Enter: 'Return',
    NumpadAdd: 'numadd', NumpadSubtract: 'numsub', NumpadMultiply: 'nummult', NumpadDivide: 'numdiv', NumpadDecimal: 'numdec',
    ScrollLock: 'Scrolllock', PrintScreen: 'PrintScreen'
  };
  function codeToKey(code) {
    if (/^F\d{1,2}$/.test(code)) return code;
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit\d$/.test(code)) return code.slice(5);
    if (/^Numpad\d$/.test(code)) return 'num' + code.slice(6);
    return KEY_MAP[code] || null;
  }
  const prettyKey = (acc) => String(acc || '').replace(/CommandOrControl|CmdOrCtrl|Control/g, 'Ctrl').replace(/\+/g, ' + ').replace(/ \+  \+ /, ' + +');

  let capturing = false;
  const keyBtn = $('keyCapture');
  // While capturing, main un-registers the global hotkey so the current key (e.g. F8) can be pressed here.
  function pauseHotkey(on) { if (ipcRenderer) ipcRenderer.send('pause-hotkey', !!on); }
  let keyMsgTimer = 0;
  function keyMsg(text) {
    $('keyMsg').textContent = text || '';
    clearTimeout(keyMsgTimer);
    if (text) keyMsgTimer = setTimeout(() => { $('keyMsg').textContent = ''; }, 5000);
  }
  function stopCapture() {
    if (capturing) pauseHotkey(false);
    capturing = false;
    keyBtn.classList.remove('capturing');
    keyBtn.textContent = prettyKey(S.toggleKey);
  }
  keyBtn.addEventListener('click', () => {
    if (capturing) { stopCapture(); return; }
    capturing = true;
    pauseHotkey(true);
    keyMsg('');
    keyBtn.classList.add('capturing');
    keyBtn.textContent = 'Press a key…';
  });
  keyBtn.addEventListener('blur', () => { if (capturing) stopCapture(); });
  keyBtn.addEventListener('keydown', async (e) => {
    if (!capturing) return;
    e.preventDefault(); e.stopPropagation();
    if (e.code === 'Escape') { stopCapture(); return; }
    if (['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'].includes(e.code)) {
      const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean);
      keyBtn.textContent = mods.join(' + ') + ' + …';
      return;
    }
    const key = codeToKey(e.code);
    if (!key) { keyMsg('That key can’t be used. Try an F-key.'); return; }
    const accel = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', key].filter(Boolean).join('+');
    capturing = false;
    pauseHotkey(false);
    keyBtn.classList.remove('capturing');
    keyBtn.textContent = prettyKey(accel);
    let res = { ok: true };
    if (ipcRenderer) {
      try { res = await ipcRenderer.invoke('set-toggle-key', accel); }
      catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
    }
    if (res && res.ok) {
      keyMsg('');
      commit({ toggleKey: accel });
    } else {
      keyMsg((res && res.error) || ('Windows would not let us use ' + prettyKey(accel) + '. Another app may own it. Try a different key.'));
      keyBtn.textContent = prettyKey(S.toggleKey);
    }
  });

  for (const id of ['onlyWhenGameFocused', 'hideWhileAiming', 'launchAtStartup']) {
    $(id).addEventListener('change', (e) => commit({ [id]: e.target.checked }));
  }
  $('aimKey').addEventListener('change', (e) => commit({ aimKey: e.target.value }));
  $('display').addEventListener('change', (e) => commit({ display: e.target.value }));
  $('enabled').addEventListener('change', (e) => { commit({ enabled: e.target.checked }); renderStatus(); });

  function renderDisplays() {
    const sel = $('display');
    const opts = [['game', 'Game monitor (auto)'], ['primary', 'Primary monitor']];
    displays.forEach((d, i) => {
      const b = d.bounds || {};
      const label = d.label || ('Display ' + (i + 1));
      opts.push([String(d.id), `${label}${b.width ? ` (${b.width}×${b.height})` : ''}${d.primary ? ' • primary' : ''}`]);
    });
    if (!opts.some(o => o[0] === S.display)) opts.push([S.display, 'Saved monitor (not connected)']);
    sel.innerHTML = '';
    for (const [v, t] of opts) {
      const o = document.createElement('option'); o.value = v; o.textContent = t; sel.appendChild(o);
    }
    sel.value = S.display;
  }

  // ---------- Reset ----------
  $('reset').addEventListener('click', () => {
    $('reset').hidden = true; $('resetConfirm').hidden = false; $('foot').classList.add('confirming'); $('resetNo').focus();
  });
  $('resetNo').addEventListener('click', () => {
    $('resetConfirm').hidden = true; $('reset').hidden = false; $('foot').classList.remove('confirming'); $('reset').focus();
  });
  $('resetYes').addEventListener('click', async () => {
    $('resetConfirm').hidden = true; $('reset').hidden = false; $('foot').classList.remove('confirming');
    try {
      const d = ipcRenderer ? await ipcRenderer.invoke('reset-settings') : DEFAULTS;
      S = normalize({ ...(d || DEFAULTS), presets: S.presets }); // saved looks survive a reset
      if (ipcRenderer) ipcRenderer.send('update-settings', S);
    } catch (err) { console.error('reset-settings failed', err); }
    syncUI({ redrawTiles: true, rebuildShape: true });
    keyMsg('');
    $('importCode').value = '';
    flash('Settings reset to defaults.');
  });

  // ---------- Backdrop picker ----------
  $('backdrops').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-bg]');
    if (!b) return;
    backdrop = b.dataset.bg;
    for (const x of $('backdrops').querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
    scheduleDraw();
  });

  // ---------- Status ----------
  function renderStatus() {
    const dot = $('statusDot'), main = $('statusMain'), sub = $('statusSub');
    const key = prettyKey(S.toggleKey);
    dot.className = 'status-dot';
    let headline, detail = '', tone = '';
    const st = status;
    const runningDetail = (x) => x.gameRunning ? (x.gameFullscreen ? 'DayZ is fullscreen' : 'DayZ is in a window') : 'DayZ not running';
    if (!S.enabled) {
      headline = 'Crosshair is off';
      detail = `Press ${key} or flip the switch to turn it on.`;
    } else if (!st) {
      headline = 'Checking for DayZ\u2026';
    } else if (st.level === 'ok' || st.level === 'warn' || st.level === 'off') {
      // main decides the level; we only word it
      if (st.level === 'ok') {
        tone = 'on';
        headline = st.gameRunning ? 'DayZ detected, crosshair showing' : 'Crosshair showing';
        detail = st.reason && !/showing/i.test(st.reason) ? st.reason : runningDetail(st);
      } else if (st.level === 'warn') {
        tone = 'warn';
        headline = st.reason || 'The crosshair may be hidden';
        detail = st.gameRunning ? runningDetail(st) + ' \u2022 see Fix for help' : '';
      } else {
        headline = !st.gameRunning ? 'DayZ not running' : (st.reason || 'Crosshair hidden');
        detail = !st.gameRunning
          ? (st.reason && !/not running/i.test(st.reason) ? st.reason : 'The crosshair appears when DayZ is the active window.')
          : runningDetail(st);
      }
    } else if (st.gameRunning && st.overlayShown && st.overlayOnTop === false) {
      tone = 'warn';                       // never claim "showing" while DayZ covers it
      headline = st.reason && !/showing/i.test(st.reason) ? st.reason : 'DayZ is covering the crosshair';
      detail = runningDetail(st) + ' \u2022 see Fix for help';
    } else if (st.overlayShown) {
      tone = 'on';
      headline = st.gameRunning ? 'DayZ detected, crosshair showing' : 'Crosshair showing';
      detail = st.reason && !/showing/i.test(st.reason) ? st.reason : runningDetail(st);
    } else if (!st.gameRunning) {
      headline = 'DayZ not running';
      detail = st.reason && !/not running/i.test(st.reason) ? st.reason : 'The crosshair appears when DayZ is the active window.';
    } else {
      tone = 'warn';
      headline = st.reason || 'Crosshair hidden';
      detail = 'DayZ detected';
    }
    if (tone) dot.classList.add(tone);
    main.textContent = headline;
    sub.textContent = detail || ' ';
    $('enabledLabel').textContent = S.enabled ? 'On' : 'Off';
    $('hintKey').textContent = key;

    renderHelp();
  }

  // ---------- "Can't see the crosshair in DayZ?" help ----------
  function setHelpOpen(open) {
    helpOpen = !!open;
    $('fixLink').setAttribute('aria-expanded', String(helpOpen));
    if ($('helpBox').hidden === helpOpen) { $('helpBox').hidden = !helpOpen; scheduleDraw(); }
  }
  // Count consecutive status pushes where DayZ covers our window, so one bad sample doesn't open the help.
  let coveredStreak = 0;
  // Keep references: step 1 is detached from the document while FSO is known to be fine
  const helpList = document.querySelector('.help-steps'), stepFso = $('stepFso'), stepWin = $('stepWin');
  const fsoFlag = $('fsoFlag'), fsoCheck = $('fsoCheck'), pathRow = $('pathRow'), gamePathEl = $('gamePath');
  function onStatus(st) {
    status = st || null;
    const covered = !!(status && S.enabled && status.gameRunning && status.overlayShown &&
      status.overlayOnTop === false && status.pushedDownPct != null);
    coveredStreak = covered ? coveredStreak + 1 : 0;
    renderStatus();
  }
  function renderHelp() {
    const st = status || {};
    const fso = st.fsoDisabled === true ? 'bad' : st.fsoDisabled === false ? 'ok' : 'unknown';
    $('fixLink').hidden = !(st.gameRunning || st.gameFullscreen || fso === 'bad' || helpOpen);
    // Auto-open once per problem kind; if the user closes it, it stays closed until a different problem shows up
    const kind = fso === 'bad' ? 'fso' : coveredStreak >= 2 ? 'covered' : '';
    if (kind && kind !== helpAutoDone) setHelpOpen(true);
    helpAutoDone = kind;

    // Step order: FSO first unless it is known to be fine, then Windowed
    if (fso === 'ok') {
      if (stepFso.parentNode) stepFso.remove();
    } else if (helpList.firstElementChild !== stepFso) {
      helpList.insertBefore(stepFso, stepWin);
    }
    $('fsoOk').hidden = fso !== 'ok';
    fsoFlag.hidden = fso !== 'bad';
    fsoCheck.hidden = fso !== 'unknown';
    $('winPrefix').hidden = fso === 'ok';
    $('helpTitle').textContent = coveredStreak >= 2 ? 'DayZ is covering the crosshair' : 'Crosshair not showing over DayZ?';

    const path = typeof st.gamePath === 'string' ? st.gamePath.trim() : '';
    pathRow.hidden = !path;
    const code = gamePathEl;
    if (code.dataset.path !== path) {
      code.dataset.path = path; code.title = path; code.textContent = '';
      const bdo = document.createElement('bdo'); bdo.dir = 'ltr'; bdo.textContent = path; // ellipsis on the left, file name stays visible
      code.appendChild(bdo);
    }
  }
  $('fixLink').addEventListener('click', () => setHelpOpen(!helpOpen));
  $('helpClose').addEventListener('click', () => { setHelpOpen(false); $('fixLink').focus(); });
  $('copyPath').addEventListener('click', async () => {
    const path = gamePathEl.dataset.path || '';
    const m = $('helpMsg');
    try {
      await copyText(path);
      m.textContent = 'Path copied. Paste it in File Explorer’s address bar to find the file.';
    } catch { m.textContent = 'Could not copy. Select the path and press Ctrl+C.'; }
    setTimeout(() => { m.textContent = ''; }, 5000);
  });

  // ---------- Sync everything from S ----------
  function syncUI({ redrawTiles = false, rebuildShape = false } = {}) {
    if (rebuildShape) buildShapeFields(); else if (shapeFor !== S.style) buildShapeFields();
    for (const k of Object.keys(fieldEls)) setField(k);
    for (const b of document.querySelectorAll('.tile')) b.setAttribute('aria-pressed', String(b.dataset.style === S.style));
    for (const b of document.querySelectorAll('.swatch')) b.setAttribute('aria-pressed', String(b.dataset.hex.toUpperCase() === S.color.toUpperCase()));
    const setVal = (id, v) => { const el = $(id); if (el && document.activeElement !== el && el.value !== v) el.value = v; };
    setVal('colorPick', S.color.toLowerCase()); setVal('colorHex', S.color.toUpperCase());
    setVal('outlinePick', S.outlineColor.toLowerCase()); setVal('outlineHex', S.outlineColor.toUpperCase());
    $('outline').checked = S.outline;
    $('outlineFields').style.opacity = S.outline ? '' : '0.45';
    for (const el of $('outlineFields').querySelectorAll('input, button')) el.disabled = !S.outline;
    $('enabled').checked = S.enabled;
    $('onlyWhenGameFocused').checked = S.onlyWhenGameFocused;
    $('hideWhileAiming').checked = S.hideWhileAiming;
    $('launchAtStartup').checked = S.launchAtStartup;
    $('aimKey').value = S.aimKey;
    $('aimKey').disabled = !S.hideWhileAiming;
    $('aimRow').classList.toggle('disabled', !S.hideWhileAiming);
    if ($('display').value !== S.display) renderDisplays();
    if (!capturing) keyBtn.textContent = prettyKey(S.toggleKey);
    renderPresets();
    if (redrawTiles) drawTiles();
    renderStatus();
    scheduleDraw();
  }

  // ---------- Init ----------
  buildStyles();
  buildColour();
  buildOutline();
  buildPosition();
  buildShapeFields();
  renderDisplays();
  syncUI({ redrawTiles: true });

  // Renderer script may load slowly or not at all; redraw once the page is fully loaded
  window.addEventListener('load', () => { drawTiles(); renderPresets(); scheduleDraw(); });

  if (ipcRenderer) {
    ipcRenderer.on('status', (_e, st) => onStatus(st));
    ipcRenderer.on('settings-changed', (_e, s) => { S = normalize(s); syncUI({ redrawTiles: true }); });
    (async () => {
      try { S = normalize(await ipcRenderer.invoke('get-settings')); }
      catch (err) { console.error('get-settings failed', err); }
      syncUI({ redrawTiles: true, rebuildShape: true });
      try { const d = await ipcRenderer.invoke('get-displays'); displays = Array.isArray(d) ? d : []; }
      catch (err) { console.warn('get-displays failed', err); }
      renderDisplays();
    })();
    window.addEventListener('beforeunload', () => { if (capturing) pauseHotkey(false); });
  }
})();
