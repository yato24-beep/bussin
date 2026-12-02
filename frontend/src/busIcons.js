import { GLYPH_PATHS } from './icons.js';

/**
 * bussin Transit Marker System (Pre-rendered Canvas Pills + Separate 28px Heading Badge)
 * - 28px circular white heading badge (34px when selected) with bold >=18px directional arrow
 * - Pre-rendered per-label route pill images (2x DPR, 22px height) with zero text-layout overhead
 * - Separate pill placement with 4px gap from badge so the heading arrow is never covered
 */

export const CATEGORY_COLORS = {
  standard: { fill: '#2563EB', outline: '#1E40AF' }, // Saturated Blue
  ac: { fill: '#15803D', outline: '#14532D' }, // Saturated Green
  express: { fill: '#EA580C', outline: '#9A3412' }, // Saturated Orange
  feeder: { fill: '#7C3AED', outline: '#5B21B6' }  // Saturated Purple
};

export const SERVICE_NAMES = {
  standard: 'Standard',
  ac: 'Vajra / Vayu Vajra (AC)',
  express: 'Express',
  feeder: 'Metro Feeder'
};

export const BADGE_SIZE_CSS = 28;
export const BADGE_GAP_CSS = 4;

const pillDimensionCache = new Map();
const registeredPillKeys = new Set();
const badgeCanvasCache = new Map();
const rotatedBadgeCache = new Map();
const pillCanvasCache = new Map();
let measureCtx = null;

function getMeasureCtx() {
  if (!measureCtx && typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    measureCtx = c.getContext('2d');
  }
  return measureCtx;
}

function createCanvas(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return canvas;
}

function drawHeadingBadge(serviceClass = 'standard', theme = 'light', isSelected = false, isDimmed = false, isUnverified = false, isStopped = false) {
  // 28px CSS (56px @ 2x) normal, 34px CSS (68px @ 2x) selected
  const size = isSelected ? 68 : 56;
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  const cfg = CATEGORY_COLORS[serviceClass] || CATEGORY_COLORS.standard;
  const isStale = isDimmed;
  if (isStale) ctx.globalAlpha = 0.9;
  else if (isUnverified) ctx.globalAlpha = 0.9;

  const cx = size / 2;
  const cy = size / 2;
  const radius = isSelected ? 27 : 24;

  ctx.save();
  if (!isDimmed) {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.24)';
    ctx.shadowBlur = 2;
    ctx.shadowOffsetY = 1;
  }
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.restore();

  if (isSelected) {
    ctx.beginPath();
    ctx.arc(cx, cy, radius + 3.5, 0, Math.PI * 2);
    ctx.strokeStyle = cfg.fill;
    ctx.lineWidth = 4;
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.strokeStyle = isUnverified ? 'rgba(100,116,139,0.65)' : (serviceClass === 'express' ? cfg.fill : (theme === 'dark' ? 'rgba(255,255,255,0.88)' : 'rgba(15,23,42,0.28)'));
  ctx.lineWidth = serviceClass === 'express' ? 3.5 : 2.2;
  ctx.stroke();

  if (isStopped) {
    // Distinct stop marker (rounded square) instead of heading arrow
    ctx.beginPath();
    ctx.roundRect(cx - 10, cy - 10, 20, 20, 4);
    ctx.fillStyle = cfg.fill;
    ctx.fill();
  } else {
    // Bold >= 18px CSS (36px @ 2x) directional arrow
    const arrowScale = isSelected ? 1.1 : 1.0;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(arrowScale, arrowScale);
    ctx.beginPath();
    ctx.moveTo(0, -19);
    ctx.lineTo(14, 17);
    ctx.lineTo(0, 9);
    ctx.lineTo(-14, 17);
    ctx.closePath();
    ctx.fillStyle = cfg.fill;
    ctx.fill();
    ctx.restore();
  }

  return ctx.getImageData(0, 0, size, size);
}

function drawHeadingBadgeCanvas(serviceClass = 'standard', theme = 'light', isSelected = false, isDimmed = false, isUnverified = false, isStopped = false) {
  const size = isSelected ? 68 : 56;
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.putImageData(drawHeadingBadge(serviceClass, theme, isSelected, isDimmed, isUnverified, isStopped), 0, 0);
  return canvas;
}

export function getBadgeCanvas(serviceClass = 'standard', theme = 'light', suffix = '') {
  const key = `badge_${serviceClass}_${theme}${suffix}`;
  let entry = badgeCanvasCache.get(key);
  if (!entry) {
    const canvas = drawHeadingBadgeCanvas(
      serviceClass,
      theme,
      suffix === '_selected',
      suffix === '_dimmed' || suffix === '_stale',
      suffix === '_unverified',
      suffix === '_stopped'
    );
    entry = { key, canvas, size: canvas.width, dataUrl: canvas.toDataURL('image/png') };
    badgeCanvasCache.set(key, entry);
  }
  return entry;
}

export function getRotatedBadgeCanvas(serviceClass = 'standard', theme = 'light', suffix = '', headingDeg = 0) {
  const step = suffix === '_stopped'
    ? 0
    : Math.round((((Number(headingDeg) || 0) % 360) + 360) % 360 / 10) % 36;
  const key = `rbadge_${serviceClass}_${theme}${suffix}_${step}`;
  let canvas = rotatedBadgeCache.get(key);
  if (!canvas) {
    const baseEntry = getBadgeCanvas(serviceClass, theme, suffix);
    const baseCanvas = baseEntry?.canvas || baseEntry;
    if (step === 0) {
      canvas = baseCanvas;
    } else {
      const size = baseCanvas.width;
      canvas = createCanvas(size, size);
      const ctx = canvas.getContext('2d');
      ctx.translate(size / 2, size / 2);
      ctx.rotate((step * 10 * Math.PI) / 180);
      ctx.drawImage(baseCanvas, -size / 2, -size / 2);
    }
    rotatedBadgeCache.set(key, canvas);
  }
  return canvas;
}

export function clearSpriteCaches() {
  badgeCanvasCache.clear();
  rotatedBadgeCache.clear();
  pillCanvasCache.clear();
}

/**
 * Measures exact CSS pixel dimensions for a pre-rendered route pill.
 */
export function measurePillSize(label = '', serviceClass = 'standard') {
  const text = String(label || '?');
  const hasGlyph = serviceClass === 'ac' || serviceClass === 'express';
  const cacheKey = `${hasGlyph ? 1 : 0}|${text}`;
  const cached = pillDimensionCache.get(cacheKey);
  if (cached) return cached;

  const ctx = getMeasureCtx();
  let textW2x = text.length * 14.5;
  if (ctx) {
    ctx.font = '700 23px "Open Sans", "Inter", system-ui, -apple-system, sans-serif';
    textW2x = ctx.measureText(text).width;
  }

  const padLeft2x = hasGlyph ? 40 : 18;
  const padRight2x = 18;
  const w2x = Math.max(76, Math.ceil((padLeft2x + textW2x + padRight2x) / 2) * 2);
  const h2x = 44; // 22px CSS

  const dims = {
    w2x,
    h2x,
    widthCss: w2x / 2,
    heightCss: h2x / 2,
    padLeft2x
  };
  pillDimensionCache.set(cacheKey, dims);
  return dims;
}

/**
 * Ensures a pre-rendered pill image for (label, serviceClass, theme, suffix) is registered on the MapLibre map.
 * Returns the image key.
 */
export function getPillCanvas(label, serviceClass = 'standard', theme = 'light', suffix = '') {
  const text = String(label || '?');
  const key = `pill_${serviceClass}_${theme}${suffix}_${text}`;
  const cached = pillCanvasCache.get(key);
  if (cached) {
    pillCanvasCache.delete(key);
    pillCanvasCache.set(key, cached);
    return cached;
  }

  const isSelected = suffix === '_selected';
  const isDimmed = suffix === '_dimmed';
  const isUnverified = suffix === '_unverified';
  const hasGlyph = serviceClass === 'ac' || serviceClass === 'express';

  const { w2x, h2x, padLeft2x, widthCss, heightCss } = measurePillSize(text, serviceClass);
  const canvas = createCanvas(w2x, h2x);
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w2x, h2x);

  const cfg = CATEGORY_COLORS[serviceClass] || CATEGORY_COLORS.standard;
  const isStale = isDimmed;
  if (isStale) ctx.globalAlpha = 0.9;
  else if (isUnverified) ctx.globalAlpha = 0.9;

  const pad = 2;
  const bw = w2x - pad * 2;
  const bh = h2x - pad * 2;
  const r = bh / 2;

  ctx.save();
  if (!isDimmed) {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.2)';
    ctx.shadowBlur = 2;
    ctx.shadowOffsetY = 1;
  }
  ctx.beginPath();
  ctx.roundRect(pad, pad, bw, bh, r);
  ctx.fillStyle = cfg.fill;
  ctx.fill();
  ctx.restore();

  ctx.beginPath();
  ctx.roundRect(pad, pad, bw, bh, r);
  ctx.strokeStyle = isSelected ? '#FFFFFF' : (isStale ? '#94A3B8' : (theme === 'dark' ? 'rgba(255,255,255,0.65)' : '#FFFFFF'));
  ctx.lineWidth = isSelected ? 3.5 : (isStale ? 2.5 : 2.0);
  ctx.stroke();

  if (hasGlyph && typeof Path2D !== 'undefined') {
    ctx.save();
    ctx.translate(11, 11);
    ctx.scale(0.92, 0.92);
    const p = new Path2D(serviceClass === 'ac' ? GLYPH_PATHS.snowflake : GLYPH_PATHS.bolt);
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (serviceClass === 'express') {
      ctx.fillStyle = '#FFFFFF';
      ctx.fill(p);
    } else {
      ctx.stroke(p);
    }
    ctx.restore();
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '700 23px "Open Sans", "Inter", system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, padLeft2x, h2x / 2 + 1);

  const entry = { key, canvas, w2x, h2x, widthCss, heightCss, dataUrl: canvas.toDataURL('image/png') };
  if (pillCanvasCache.size >= 2000) {
    const oldest = pillCanvasCache.keys().next().value;
    if (oldest) pillCanvasCache.delete(oldest);
  }
  pillCanvasCache.set(key, entry);
  return entry;
}

export function ensurePillImage(map, label, serviceClass = 'standard', theme = 'light', suffix = '') {
  const entry = getPillCanvas(label, serviceClass, theme, suffix);
  if (!map || (registeredPillKeys.has(entry.key) && map.hasImage(entry.key))) {
    return entry.key;
  }
  const ctx = entry.canvas.getContext('2d');
  if (map.hasImage(entry.key)) map.removeImage(entry.key);
  map.addImage(entry.key, ctx.getImageData(0, 0, entry.canvas.width, entry.canvas.height), { pixelRatio: 2 });
  registeredPillKeys.add(entry.key);
  return entry.key;
}

export function clearRegisteredPills() {
  registeredPillKeys.clear();
}

export function registerMapIcons(map, theme = 'light') {
  clearRegisteredPills();
  const serviceClasses = ['standard', 'ac', 'express', 'feeder'];
  const states = [
    { suffix: '', isSelected: false, isDimmed: false, isUnverified: false },
    { suffix: '_selected', isSelected: true, isDimmed: false, isUnverified: false },
    { suffix: '_dimmed', isSelected: false, isDimmed: true, isUnverified: false },
    { suffix: '_unverified', isSelected: false, isDimmed: false, isUnverified: true }
  ];

  for (const sc of serviceClasses) {
    for (const s of states) {
      const badgeImg = drawHeadingBadge(sc, theme, s.isSelected, s.isDimmed, s.isUnverified);
      const badgeName = `badge_${sc}${s.suffix}`;
      if (map.hasImage(badgeName)) map.removeImage(badgeName);
      map.addImage(badgeName, badgeImg, { pixelRatio: 2 });
    }
  }
}
