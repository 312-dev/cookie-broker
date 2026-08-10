#!/usr/bin/env python3
"""Draw the extension icon at every size Chrome asks for.

    python3 tools/make-icons.py

Original artwork, so it carries the repository's licence and there is no
third-party icon set to attribute or to re-check the terms of later.

Kept as a generator rather than four checked-in images that nobody can edit.
The interesting constraint is 16px in the toolbar, where a pinned icon spends
its whole life: at that size a shape survives and a picture does not. Hence a
bitten disc, which is unmistakably a cookie in silhouette alone, and a rim dark
enough to hold an edge against a light toolbar and a dark one.

Stdlib only. PNG is a short format and pulling in an imaging library to write
four small files would be a dependency for the length of one function.
"""

from __future__ import annotations

import struct
import zlib
from pathlib import Path

SIZES = (16, 32, 48, 128)
OUT = Path(__file__).resolve().parent.parent / "extension" / "icons"

# Sampled per pixel and averaged down. 4x is enough for edges this smooth, and
# keeps the 128px render well under a second.
SUPERSAMPLE = 4

# Warm and mid-toned on purpose. A pale icon disappears into a light toolbar
# and a dark one disappears into a dark toolbar; this reads against both.
FILL = (224, 164, 88)
RIM = (122, 74, 34)
CHIP = (74, 42, 18)

# Everything below is a fraction of the icon's width, so one description
# renders at every size.
CX, CY = 0.50, 0.53
R_OUTER = 0.45
R_INNER = 0.39           # the gap to R_OUTER is the rim, ~1px at 16
BITE = (0.88, 0.15, 0.27)  # x, y, radius. Centre sits well off the disc edge,
                           # so the cut severs the rim cleanly instead of
                           # grazing it and leaving a detached sliver behind.
CHIPS = (
    (0.35, 0.38, 0.075),
    (0.60, 0.60, 0.075),
    (0.36, 0.68, 0.065),
)


def _sample(x: float, y: float) -> tuple[int, int, int, int]:
    """Colour of one point in the unit square, transparent where nothing is."""
    bx, by, br = BITE
    if (x - bx) ** 2 + (y - by) ** 2 <= br * br:
        # The bite is taken out of the finished cookie, rim included, which is
        # what makes the notch read as a bite and not as a dent.
        return (0, 0, 0, 0)

    d2 = (x - CX) ** 2 + (y - CY) ** 2
    if d2 > R_OUTER * R_OUTER:
        return (0, 0, 0, 0)
    if d2 > R_INNER * R_INNER:
        return (*RIM, 255)

    for cx, cy, cr in CHIPS:
        if (x - cx) ** 2 + (y - cy) ** 2 <= cr * cr:
            return (*CHIP, 255)
    return (*FILL, 255)


def _render(size: int) -> bytes:
    """RGBA rows for one icon, averaged down from a supersampled grid."""
    rows = bytearray()
    step = 1.0 / (size * SUPERSAMPLE)
    for py in range(size):
        rows.append(0)  # PNG filter type 0 (None) for this scanline
        for px in range(size):
            r = g = b = a = 0
            for sy in range(SUPERSAMPLE):
                for sx in range(SUPERSAMPLE):
                    x = (px * SUPERSAMPLE + sx + 0.5) * step
                    y = (py * SUPERSAMPLE + sy + 0.5) * step
                    sr, sg, sb, sa = _sample(x, y)
                    # Weighted by coverage, so a half-covered edge pixel does
                    # not drag the colour toward black through its own
                    # transparent half.
                    r += sr * sa
                    g += sg * sa
                    b += sb * sa
                    a += sa
            if a:
                rows.extend((round(r / a), round(g / a), round(b / a),
                             round(a / (SUPERSAMPLE * SUPERSAMPLE))))
            else:
                rows.extend((0, 0, 0, 0))
    return bytes(rows)


def _chunk(kind: bytes, payload: bytes) -> bytes:
    return (struct.pack(">I", len(payload)) + kind + payload
            + struct.pack(">I", zlib.crc32(kind + payload) & 0xFFFFFFFF))


def write_png(path: Path, size: int) -> None:
    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    path.write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", header)
        + _chunk(b"IDAT", zlib.compress(_render(size), 9))
        + _chunk(b"IEND", b"")
    )


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for size in SIZES:
        path = OUT / f"icon-{size}.png"
        write_png(path, size)
        print(f"{path.relative_to(OUT.parent.parent)}  {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()
