#!/usr/bin/env python3
"""Draw public/icon.svg as public/icon.ico, the icon of the Windows shortcut.

The SVG is a 32x32 design. This script draws the same shapes with Pillow and
reads the background color and the dot color from the SVG.
Run it again after you change the colors in icon.svg:

    python3 bin/make-icon.py [output.ico] [preview.png]

Requires Pillow (pip install pillow).
"""
import re
import sys
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SVG = (ROOT / "public" / "icon.svg").read_text()
BACKGROUND = re.search(r'<rect[^>]*fill="([^"]+)"', SVG).group(1)
DOT = re.search(r'<circle[^>]*fill="([^"]+)"', SVG).group(1)
SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]


def render(px):
    ss = 8  # Draw at 8 times the size, then shrink, for smooth edges.
    k = px * ss / 32
    im = Image.new("RGBA", (px * ss, px * ss), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([0, 0, 32 * k - 1, 32 * k - 1], radius=7 * k, fill=BACKGROUND)
    w = 2.6 * k

    def stroke(points):
        pts = [(x * k, y * k) for x, y in points]
        d.line(pts, fill="white", width=round(w), joint="curve")
        for x, y in (pts[0], pts[-1]):  # Round line caps.
            d.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill="white")

    stroke([(8, 11), (13, 16), (8, 21)])
    stroke([(16, 21), (24, 21)])
    d.ellipse([22 * k, 6 * k, 28 * k, 12 * k], fill=DOT)
    return im.resize((px, px), Image.LANCZOS)


out = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "public" / "icon.ico"
frames = [render(s) for s in SIZES]
frames[-1].save(out, format="ICO", sizes=[(s, s) for s in SIZES], append_images=frames[:-1])
if len(sys.argv) > 2:
    render(256).save(sys.argv[2])
print(f"Wrote {out} ({BACKGROUND}, {SIZES[0]}-{SIZES[-1]} px)")
