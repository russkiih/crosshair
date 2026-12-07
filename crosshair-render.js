// Crosshair renderer (Canvas 2D). Shared by the overlay (index.html) and the dashboard preview.
// API (docs/CONTRACT.md):
//   draw(ctx, settings, { cx, cy, scale = 1 })  draws centred at (cx, cy) in CSS px; applies offsetX/offsetY * scale.
//   bounds(settings)                            half-size (px, scale 1) of a square around (cx, cy) that holds
//                                               the whole drawing, incl. outline and offsets.
//
// How it stays crisp: the shape is built in an offscreen canvas in device pixels with integer-snapped geometry,
// then copied to the target with smoothing off (nearest neighbour). scale > 1 magnifies that pixel grid, so the
// dashboard preview shows exactly the pixels the overlay will draw.
//
// Centre: (cx, cy) is the top-left corner of the centre pixel. Odd line thickness is centred on that pixel's
// centre; even thickness is centred on (cx, cy) itself, so arms are exactly symmetric either way.
//
// Layers: shape and outline are each drawn opaque into their own offscreen canvas, the shape is cut out of the
// outline, then each layer is composited once with its own alpha. Overlapping parts never double up.
(function () {
  const SQRT1_2 = Math.SQRT1_2;
  const PIXEL_DOT_MAX = 6;   // dots up to this size are drawn as crisp pixel discs, bigger ones anti-aliased
  const PIXEL_RING_MAX = 20; // rings up to this radius are rasterised per pixel (crisp), bigger ones anti-aliased
  const LINE_STYLES = new Set(['cross', 'cross_dot', 't_shape', 'circle', 'dot_circle', 'chevron', 'square']);

  function num(v, d) { v = Number(v); return Number.isFinite(v) ? v : d; }

  // Integer geometry in device pixels (m = device px per CSS px).
  function geometry(s, m) {
    const sz = (v, d) => Math.max(1, Math.round(num(v, d) * m));
    const style = s.style || 'cross_dot';
    const t = sz(s.thickness, 2);
    const L = sz(s.length, 7);
    const g = Math.max(0, Math.round(num(s.gap, 3) * m));
    const r = sz(s.radius, 8);
    let d = sz(s.dotSize, 3);
    const o = s.outline ? Math.max(0, Math.round(num(s.outlineThickness, 1) * m)) : 0;

    // Parity of the centre: odd -> centre of a pixel, even -> pixel corner.
    const odd = LINE_STYLES.has(style) ? (t % 2 === 1) : (d % 2 === 1);
    const hasDot = style === 'dot' || style === 'cross_dot' || style === 'dot_circle';
    // A small dot whose parity doesn't match the centre can't be both crisp and symmetric: grow it by 1px
    // (e.g. the default 3px dot inside a 2px-thick cross becomes a round 4px pixel dot).
    if (hasDot && d <= PIXEL_DOT_MAX && (d % 2 === 1) !== odd) d += 1;

    return { style, t, L, g, r, d, o, odd, hasDot };
  }

  // Elements relative to the centre point P = (0, 0) (P is a pixel centre when odd, a pixel corner when even).
  // rect: {k:'rect', x, y, w, h}; disc: {k:'disc', r}; ring: {k:'ring', r, w}; sq: {k:'sq', r, w}; chev: {k:'chev', L, w}
  function elements(G) {
    const { style, t, L, g, r, d, odd } = G;
    const hc = odd ? 0.5 : 0;   // half of the centre pixel
    const ht = t / 2;
    const out = [];
    const arms = (top) => {
      const a = hc + g;          // distance from P to the arm's inner end
      out.push({ k: 'rect', x: a, y: -ht, w: L, h: t });           // right
      out.push({ k: 'rect', x: -a - L, y: -ht, w: L, h: t });      // left
      out.push({ k: 'rect', x: -ht, y: a, w: t, h: L });           // bottom
      if (top) out.push({ k: 'rect', x: -ht, y: -a - L, w: t, h: L });
      if (a < ht) out.push({ k: 'rect', x: -ht, y: -ht, w: t, h: t }); // close the centre when gap is 0
    };
    const dot = () => {
      if (d <= PIXEL_DOT_MAX) out.push({ k: 'pdisc', d });
      else out.push({ k: 'disc', r: d / 2 });
    };
    switch (style) {
      case 'dot': dot(); break;
      case 'cross': arms(true); break;
      case 'cross_dot': arms(true); dot(); break;
      case 't_shape': arms(false); break;
      case 'circle': out.push({ k: 'ring', r, w: t }); break;
      case 'dot_circle': out.push({ k: 'ring', r, w: t }); dot(); break;
      case 'chevron': out.push({ k: 'chev', L, w: t }); break;
      case 'square': out.push({ k: 'sq', r, w: t }); break;
      default: arms(true); dot();
    }
    return out;
  }

  // Max |x| or |y| reached by the elements (relative to P), grown by e (outline).
  function extent(els, e) {
    let m = 0;
    for (const el of els) {
      switch (el.k) {
        case 'rect': m = Math.max(m, Math.abs(el.x) + e, Math.abs(el.x + el.w) + e, Math.abs(el.y) + e, Math.abs(el.y + el.h) + e); break;
        case 'disc': m = Math.max(m, el.r + e); break;
        case 'pdisc': m = Math.max(m, el.d / 2 + e); break;
        case 'ring': case 'sq': m = Math.max(m, el.r + el.w / 2 + e); break;
        case 'chev': m = Math.max(m, (el.L + e) * SQRT1_2 + el.w / 2 + e, el.w * SQRT1_2 + e * 1.5); break;
      }
    }
    return m;
  }

  // Crisp ring: a pixel is solid if at least half of it (4x4 samples) lies between radii ri and ro from P.
  // Hard 0/1 alpha; computed from distances to P only, so it is exactly 4-way symmetric.
  function pixelRing(c, px, py, ri, ro) {
    ri = Math.max(0, ri);
    const n = Math.ceil(ro) + 1, x0 = Math.floor(px) - n, y0 = Math.floor(py) - n;
    const ri2 = ri * ri, ro2 = ro * ro;
    for (let y = y0; y < y0 + 2 * n + 1; y++) {
      let run = -1;
      for (let x = x0; x <= x0 + 2 * n + 1; x++) {
        let hit = 0;
        if (x < x0 + 2 * n + 1) {
          for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
            const dx = x + (sx + 0.5) / 4 - px, dy = y + (sy + 0.5) / 4 - py, d2 = dx * dx + dy * dy;
            if (d2 >= ri2 && d2 <= ro2) hit++;
          }
        }
        const on = hit >= 8;
        if (on && run < 0) run = x;
        if (!on && run >= 0) { c.fillRect(run, y, x - run, 1); run = -1; }
      }
    }
  }

  // Paint the elements at P = (px, py), grown by e px (e = 0 for the shape, outline thickness for the outline).
  function paint(c, els, px, py, e) {
    for (const el of els) {
      switch (el.k) {
        case 'rect':
          c.fillRect(px + el.x - e, py + el.y - e, el.w + 2 * e, el.h + 2 * e);
          break;
        case 'pdisc': {
          // Pixel-art disc of diameter D centred on P: a pixel is in if its centre is within D/2 of P.
          const D = el.d + 2 * e, R = D / 2;
          for (let j = 0; j < D; j++) {
            const yc = -R + j + 0.5;
            let w = 0;
            for (let i = 0; i < D; i++) { const xc = -R + i + 0.5; if (xc * xc + yc * yc <= R * R + 0.01) w++; }
            if (w) c.fillRect(px - w / 2, py - R + j, w, 1);
          }
          break;
        }
        case 'disc':
          c.beginPath(); c.arc(px, py, el.r + e, 0, Math.PI * 2); c.fill();
          break;
        case 'ring':
          if (el.r <= PIXEL_RING_MAX) { pixelRing(c, px, py, el.r - el.w / 2 - e, el.r + el.w / 2 + e); break; }
          c.lineWidth = el.w + 2 * e;
          c.beginPath(); c.arc(px, py, el.r, 0, Math.PI * 2); c.stroke();
          break;
        case 'sq': {
          const ro = el.r + el.w / 2 + e, ri = el.r - el.w / 2 - e;
          c.beginPath();
          c.rect(px - ro, py - ro, 2 * ro, 2 * ro);
          if (ri > 0) c.rect(px - ri, py - ri, 2 * ri, 2 * ri);
          c.fill('evenodd');
          break;
        }
        case 'chev': {
          // ^ : apex at P, arms down-left and down-right at 45 degrees. Outline extends the ends by e.
          const k = (el.L + e) * SQRT1_2;
          c.lineWidth = el.w + 2 * e;
          c.lineJoin = 'miter'; c.miterLimit = 4; c.lineCap = 'butt';
          c.beginPath(); c.moveTo(px - k, py + k); c.lineTo(px, py); c.lineTo(px + k, py + k); c.stroke();
          break;
        }
      }
    }
  }

  function makeCanvas(w, h) {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h; return cv;
  }

  // Copy the half at or right of / below the centre over the other half, mirrored about P, so anti-aliased
  // diagonals and arcs come out exactly symmetric (the rasteriser alone is off by a few alpha levels).
  function mirror(cv, P, axis) {
    const N = cv.width, h = Math.floor(P);
    const tmp = makeCanvas(N, N);
    tmp.getContext('2d').drawImage(cv, 0, 0);
    const c = cv.getContext('2d');
    c.save();
    c.beginPath();
    if (axis === 'x') c.rect(0, 0, h, N); else c.rect(0, 0, N, h);
    c.clip();
    c.clearRect(0, 0, N, N);
    if (axis === 'x') c.setTransform(-1, 0, 0, 1, 2 * P, 0); else c.setTransform(1, 0, 0, -1, 0, 2 * P);
    c.drawImage(tmp, 0, 0);
    c.restore();
  }

  function layer(N, color, els, P, e, style) {
    const cv = makeCanvas(N, N);
    const c = cv.getContext('2d');
    c.fillStyle = color; c.strokeStyle = color;
    paint(c, els, P, P, e);
    mirror(cv, P, 'x');
    if (style !== 't_shape' && style !== 'chevron') mirror(cv, P, 'y');
    return cv;
  }

  function draw(ctx, settings, opts) {
    const s = settings || {};
    const o = opts || {};
    const scale = num(o.scale, 1) > 0 ? num(o.scale, 1) : 1;
    const T = ctx.getTransform ? ctx.getTransform() : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    const m = Math.abs(T.a) || 1;   // device px per CSS px (devicePixelRatio)

    const G = geometry(s, m);
    const els = elements(G);
    const H = Math.ceil(extent(els, G.o)) + 2;     // offscreen half size
    const N = 2 * H + 2;
    const P = H + (G.odd ? 0.5 : 0);               // centre point inside the offscreen canvas

    const shape = layer(N, s.color || '#00FF66', els, P, 0, G.style);
    let outline = null;
    if (G.o > 0) {
      outline = layer(N, s.outlineColor || '#000000', els, P, G.o, G.style);
      const oc = outline.getContext('2d');
      oc.globalCompositeOperation = 'destination-out';
      oc.drawImage(shape, 0, 0);                   // outline only where the shape isn't
    }

    // Target position in device px.
    const x = num(o.cx, 0) + num(s.offsetX, 0) * scale;
    const y = num(o.cy, 0) + num(s.offsetY, 0) * scale;
    const dx = T.a * x + T.c * y + T.e;
    const dy = T.b * x + T.d * y + T.f;
    const S = scale;                               // device px per offscreen px
    let ox, oy;
    if (S === 1) {                                 // offscreen pixel H lands on the device pixel at (dx, dy)
      ox = Math.round(dx) - H; oy = Math.round(dy) - H;
    } else {                                       // magnified: put the centre point P exactly on (dx, dy)
      ox = Math.round(dx - P * S); oy = Math.round(dy - P * S);
    }

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.imageSmoothingEnabled = false;
    const op = Math.min(1, Math.max(0, num(s.opacity, 100) / 100));
    const oop = Math.min(1, Math.max(0, num(s.outlineOpacity, 80) / 100));
    if (outline && oop > 0) { ctx.globalAlpha = oop; ctx.drawImage(outline, ox, oy, N * S, N * S); }
    if (op > 0) { ctx.globalAlpha = op; ctx.drawImage(shape, ox, oy, N * S, N * S); }
    ctx.restore();
  }

  function bounds(settings) {
    const s = settings || {};
    const G = geometry(s, 1);
    const off = Math.max(Math.abs(num(s.offsetX, 0)), Math.abs(num(s.offsetY, 0)));
    return Math.ceil(extent(elements(G), G.o)) + 1 + off;
  }

  const api = { draw, bounds };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.CrosshairRender = api;
})();
