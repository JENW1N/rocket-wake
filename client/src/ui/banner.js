// client/src/ui/banner.js — V8.3 player banners + borders (John).
//
// The standard banner is John's layered-wave design, drawn PROCEDURALLY in
// grayscale-lightness bands of one hue — which is exactly why tinting works:
// pick any color and the bands become lightness steps of it (the default
// "white & gray" is just the zero-saturation case). No image assets.
//
// drawBanner(canvas, { design, colorHex, border, accentHex }) fills the canvas.
// avatarSvg() returns the blank head+shoulders mark (no profile pictures).

import { STYLE } from '../../../shared/constants.js';

// hex → {h, s} (lightness supplied per band)
function hexHS(hex) {
  const r = ((hex >> 16) & 255) / 255;
  const g = ((hex >> 8) & 255) / 255;
  const b = (hex & 255) / 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const d = mx - mn;
  let h = 0;
  if (d > 1e-6) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const l = (mx + mn) / 2;
  const s = d < 1e-6 ? 0 : d / (1 - Math.abs(2 * l - 1));
  return { h, s: Math.min(1, s) };
}

const hsl = (h, s, l) => `hsl(${h.toFixed(0)} ${(s * 100).toFixed(0)}% ${(l * 100).toFixed(0)}%)`;

// deterministic per-design wave parameters
function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function drawBanner(cv, { design = 0, colorHex = 0xdfe6ea, border = 0, accentHex = 0x37d5f2 } = {}) {
  const cx = cv.getContext('2d');
  const w = cv.width, h = cv.height;
  const { h: hue, s: sat } = hexHS(colorHex);
  // zero-sat colors keep a whisper of blue-gray coolness like the source art
  const s = sat < 0.05 ? 0.03 : Math.min(0.75, sat * 0.9);

  cx.clearRect(0, 0, w, h);
  cx.fillStyle = hsl(hue, s, 0.90);
  cx.fillRect(0, 0, w, h);

  const rnd = mulberry(1783 + design * 7919);
  const bands = 6;
  for (let i = 0; i < bands; i++) {
    const yBase = h * (0.12 + (i / bands) * 0.95);
    const amp = h * (0.14 + rnd() * 0.16);
    const phase = rnd() * Math.PI * 2;
    const freq = 1.1 + rnd() * 1.4;
    // alternate lighter/darker steps around the base, darkening slightly with depth
    const light = i % 2 === 0
      ? 0.955 - i * 0.018
      : 0.865 - i * 0.02;
    cx.fillStyle = hsl(hue, s, Math.max(0.55, light));
    cx.beginPath();
    cx.moveTo(0, yBase + Math.sin(phase) * amp);
    const steps = 24;
    for (let k = 1; k <= steps; k++) {
      const x = (w * k) / steps;
      const y = yBase + Math.sin(phase + (k / steps) * Math.PI * freq * 2) * amp;
      cx.lineTo(x, y);
    }
    cx.lineTo(w, h);
    cx.lineTo(0, h);
    cx.closePath();
    cx.fill();
  }

  // subtle left-to-right readability scrim so the name always pops
  const grad = cx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, 'rgba(8, 24, 38, 0.55)');
  grad.addColorStop(0.55, 'rgba(8, 24, 38, 0.18)');
  grad.addColorStop(1, 'rgba(8, 24, 38, 0)');
  cx.fillStyle = grad;
  cx.fillRect(0, 0, w, h);

  drawBorder(cx, w, h, border, accentHex);
}

function drawBorder(cx, w, h, border, accentHex) {
  const name = STYLE.borders[border] ?? 'none';
  const acc = '#' + (accentHex ?? 0x37d5f2).toString(16).padStart(6, '0');
  cx.save();
  switch (name) {
    case 'steel':
      cx.strokeStyle = 'rgba(184, 196, 204, 0.9)';
      cx.lineWidth = 2;
      cx.strokeRect(1, 1, w - 2, h - 2);
      break;
    case 'keel': { // raked accent keel down the hoist side — the game's signature cut
      cx.fillStyle = acc;
      cx.beginPath();
      cx.moveTo(0, 0); cx.lineTo(7, 0); cx.lineTo(3, h); cx.lineTo(0, h);
      cx.closePath(); cx.fill();
      cx.strokeStyle = 'rgba(234, 246, 255, 0.25)';
      cx.lineWidth = 1;
      cx.strokeRect(0.5, 0.5, w - 1, h - 1);
      break;
    }
    case 'gold':
      cx.strokeStyle = '#ffd75e';
      cx.lineWidth = 2;
      cx.strokeRect(1, 1, w - 2, h - 2);
      cx.strokeStyle = 'rgba(255, 215, 94, 0.45)';
      cx.lineWidth = 1;
      cx.strokeRect(4.5, 4.5, w - 9, h - 9);
      break;
    // 'none': nothing
  }
  cx.restore();
}

// The blank captain: head + shoulders, no faces, no pictures (John).
export function avatarSvg(doc, size = 34) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 40 40');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.classList.add('rw-avatar');
  const head = doc.createElementNS(NS, 'circle');
  head.setAttribute('cx', '20'); head.setAttribute('cy', '13.5'); head.setAttribute('r', '7.5');
  const body = doc.createElementNS(NS, 'path');
  body.setAttribute('d', 'M6 38 C6 27.5 12 23 20 23 C28 23 34 27.5 34 38 Z');
  for (const el of [head, body]) {
    el.setAttribute('fill', 'rgba(234, 246, 255, 0.92)');
    svg.appendChild(el);
  }
  return svg;
}

// Convenience: a ready-to-use banner card element (canvas bg + avatar + name).
export function bannerCard(doc, { width = 264, height = 58 } = {}) {
  const root = doc.createElement('div');
  root.className = 'rw-pbanner';
  root.style.width = width + 'px';
  root.style.height = height + 'px';
  const cv = doc.createElement('canvas');
  cv.width = width * 2;   // 2× for crispness
  cv.height = height * 2;
  cv.className = 'rw-pbanner-cv';
  const av = avatarSvg(doc, Math.round(height * 0.62));
  const name = doc.createElement('span');
  name.className = 'rw-pbanner-name';
  const tag = doc.createElement('span');
  tag.className = 'rw-pbanner-tag';
  root.append(cv, av, name, tag);
  return {
    el: root,
    setName(text) { name.textContent = text ?? ''; },
    setTag(text) {
      tag.textContent = text ?? '';
      tag.style.display = text ? '' : 'none';
      root.classList.toggle('rw-has-tag', !!text);
    },
    render(style) {
      const banc = style?.banc ?? 0;
      const bord = style?.bord ?? 0;
      const design = style?.ban ?? 0;
      drawBanner(cv, {
        design,
        colorHex: STYLE.accents[banc] ?? 0xdfe6ea,
        border: bord,
        accentHex: STYLE.accents[(style?.blue?.acc ?? 0)] ?? 0x37d5f2
      });
    }
  };
}
