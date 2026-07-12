# scripts/paintkit.py — V10 Paint Kit mask generator (John: RL-style paint that
# respects accents, decals that work on AI-generated hulls).
#
# Per hull, from the AI-baked diffuse:
#   masks.png     RGBA — R = PAINT mask (body panels take the primary color),
#                        G = ACCENT mask (trim details take the accent color).
#   paintkit.jpg  composite detail map — grayscale detail where paintable
#                 (multiply-friendly, like diffuse-gray), ORIGINAL color where
#                 not (seats, glass, motor keep their factory look).
#
# Region picking is HUE CLUSTERING with per-hull overrides in paintkit.json:
#   { "<type>": { "body": [[h0,h1],…], "accent": [[h0,h1],…],
#                  "bodyIncludesNeutral": true } }
# Hues are 0-360. "Neutral" = low-saturation pixels (white/gray gelcoat) —
# usually body. Run, eyeball masks.png, tighten ranges, rerun. Deterministic.
#
# Usage: python3 scripts/paintkit.py [type …]   (default: all hulls)

import json
import os
import sys

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODELS = os.path.join(ROOT, 'client', 'assets', 'models')
CONFIG = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'paintkit.json')

DEFAULTS = {
    # sat/val gates: below sat → "neutral"; below val → shadow/black trim
    'satGate': 0.22,
    'valGate': 0.16,
    'bodyIncludesNeutral': True,
    'body': [],      # explicit hue ranges; empty → auto (dominant hue cluster)
    'accent': [],    # explicit hue ranges; empty → auto (2nd saturated cluster)
}


def load_config():
    if os.path.exists(CONFIG):
        with open(CONFIG) as f:
            return json.load(f)
    return {}


def hue_histogram(hsv_px, w, h, sat_gate, val_gate):
    """36-bucket hue histogram over confidently-saturated pixels."""
    hist = [0] * 36
    for y in range(0, h, 2):          # stride 2: plenty for a histogram
        for x in range(0, w, 2):
            hh, ss, vv = hsv_px[x, y]
            if ss / 255 < sat_gate or vv / 255 < val_gate:
                continue
            hist[int(hh / 256 * 36) % 36] += 1
    return hist


def top_ranges(hist, n=2, spread=1, min_gap=3):
    """The n strongest hue buckets → [h0,h1] ranges; later picks must sit at
    least min_gap buckets from earlier ones (an accent adjacent to the body
    hue is just body noise, not trim)."""
    order = sorted(range(36), key=lambda i: -hist[i])
    out = []
    picked = []
    for b in order:
        if hist[b] == 0:
            continue
        if any(min(abs(b - q), 36 - abs(b - q)) <= min_gap for q in picked):
            continue
        picked.append(b)
        lo, hi = b - spread, b + spread
        out.append([lo * 10 % 360, (hi + 1) * 10 % 360])
        if len(out) >= n:
            break
    return out


def in_ranges(hue_deg, ranges):
    for h0, h1 in ranges:
        if h0 <= h1:
            if h0 <= hue_deg < h1:
                return True
        elif hue_deg >= h0 or hue_deg < h1:  # wrapped range
            return True
    return False


def build(hull, cfg):
    d = os.path.join(MODELS, hull)
    diffuse = Image.open(os.path.join(d, 'diffuse.jpg')).convert('RGB')
    gray = Image.open(os.path.join(d, 'diffuse-gray.jpg')).convert('RGB').resize(diffuse.size)
    hsv = diffuse.convert('HSV')
    w, h = diffuse.size
    dpx, gpx, hpx = diffuse.load(), gray.load(), hsv.load()

    opts = dict(DEFAULTS)
    opts.update(cfg.get(hull, {}))

    body_ranges = opts['body']
    accent_ranges = opts['accent']
    if not body_ranges or not accent_ranges:
        hist = hue_histogram(hpx, w, h, opts['satGate'], opts['valGate'])
        auto = top_ranges(hist, n=2)
        if not body_ranges:
            body_ranges = [auto[0]] if auto else []
        if not accent_ranges:
            accent_ranges = [auto[1]] if len(auto) > 1 else []

    masks = Image.new('RGBA', (w, h))
    kit = Image.new('RGB', (w, h))
    mpx, kpx = masks.load(), kit.load()
    for y in range(h):
        for x in range(w):
            hh, ss, vv = hpx[x, y]
            hue = hh / 255 * 360
            sat = ss / 255
            val = vv / 255
            neutral = sat < opts['satGate']
            dark = val < opts['valGate']
            paint = 0
            accent = 0
            if not dark:
                if in_ranges(hue, body_ranges) and not neutral:
                    paint = 255
                elif neutral and opts['bodyIncludesNeutral']:
                    paint = 255
                elif in_ranges(hue, accent_ranges) and not neutral:
                    accent = 255
            mpx[x, y] = (paint, accent, 0, 255)
            # composite: grayscale detail where paintable, factory color elsewhere
            kpx[x, y] = gpx[x, y] if paint else dpx[x, y]

    # de-speckle: 3px median on the mask channels kills isolated texel noise
    from PIL import ImageFilter
    r, g, b, a = masks.split()
    r = r.filter(ImageFilter.MedianFilter(5))
    g = g.filter(ImageFilter.MedianFilter(5))
    masks = Image.merge('RGBA', (r, g, b, a))
    mpx = masks.load()
    # kit follows the smoothed masks: grayscale detail wherever PAINT or ACCENT
    # colors multiply in (true color), factory pixels everywhere else
    for y in range(h):
        for x in range(w):
            mp = mpx[x, y]
            kpx[x, y] = gpx[x, y] if (mp[0] > 127 or mp[1] > 127) else dpx[x, y]

    masks.save(os.path.join(d, 'masks.png'), optimize=True)
    kit.save(os.path.join(d, 'paintkit.jpg'), quality=88)
    pb = sum(1 for y in range(0, h, 4) for x in range(0, w, 4) if mpx[x, y][0])
    ab = sum(1 for y in range(0, h, 4) for x in range(0, w, 4) if mpx[x, y][1])
    total = (w // 4) * (h // 4)
    print(f'{hull}: body ranges {body_ranges} accent {accent_ranges} — '
          f'paint {100 * pb // total}% accent {100 * ab // total}% of texels')


def main():
    cfg = load_config()
    hulls = sys.argv[1:] or sorted(os.listdir(MODELS))
    for hull in hulls:
        if os.path.isdir(os.path.join(MODELS, hull)):
            build(hull, cfg)


if __name__ == '__main__':
    main()
