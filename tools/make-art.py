"""Build the orb's face images from the user's character art.

Output: native/images/*.png (256x256 RGBA, alpha-trimmed squares).

The source artwork already carries a transparent background with a soft edge, so
this trims the empty margin, pads to a square and downsamples using the source
alpha. For opaque artwork, the white-background fallback removes edge-connected
white before resizing.

Run: python tools/make-art.py <source_dir>
"""

import argparse
import tempfile
from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
OUT_DIR = HERE.parent / "native" / "images"
PREVIEW = Path(tempfile.gettempdir()) / "dsh-activity-orb-preview.png"

TARGET = 256
MARGIN = 0.02
ALPHA_FLOOR = 8   # ignore faint halos when measuring the subject's bounding box
WHITE = 244       # only used by the opaque-source fallback

# Key -> (source filename, x bias, y bias). Missing source files are skipped.
SRC = {
    "think": ("思考中.png", 0.0, 0.0),
    "running": ("运行中.png", 0.0, 0.0),
    "done": ("已完成.png", 0.0, 0.0),
    "wait": ("等你回答或者授权.png", 0.0, 0.0),
    "error": ("错误.png", 0.0, 0.0),
    "idle": ("空闲.png", 0.0, 0.0),
    "offline": ("离线.png", 0.0, 0.0),
}


def background_mask(white: np.ndarray) -> np.ndarray:
    """Flood fill from the canvas border through near-white pixels."""
    height, width = white.shape
    seen = np.zeros((height, width), dtype=bool)
    stack = deque()
    for x in range(width):
        for y in (0, height - 1):
            if white[y, x]:
                stack.append((y, x))
    for y in range(height):
        for x in (0, width - 1):
            if white[y, x]:
                stack.append((y, x))
    while stack:
        y, x = stack.pop()
        if seen[y, x] or not white[y, x]:
            continue
        left = x
        while left > 0 and white[y, left - 1] and not seen[y, left - 1]:
            left -= 1
        right = x
        while right < width - 1 and white[y, right + 1] and not seen[y, right + 1]:
            right += 1
        seen[y, left:right + 1] = True
        for ny in (y - 1, y + 1):
            if ny < 0 or ny >= height:
                continue
            open_pixels = white[ny, left:right + 1] & ~seen[ny, left:right + 1]
            idx = np.nonzero(open_pixels)[0]
            if idx.size == 0:
                continue
            breaks = np.nonzero(np.diff(idx) > 1)[0]
            starts = np.concatenate(([idx[0]], idx[breaks + 1]))
            for start in starts:
                stack.append((ny, left + int(start)))
    return seen


def alpha_of(path: Path) -> tuple[Image.Image, str]:
    """Return an RGBA image plus the strategy that produced its transparency."""
    with Image.open(path) as image:
        if image.mode in ("RGBA", "LA", "PA") or "transparency" in image.info:
            rgba = image.convert("RGBA")
            if np.asarray(rgba)[:, :, 3].min() < 250:
                return rgba, "alpha"
        rgb = np.asarray(image.convert("RGB"))
    white = (rgb >= WHITE).all(axis=2)
    bg = background_mask(white)
    alpha = np.where(bg, 0, 255).astype(np.uint8)
    rgba = Image.fromarray(np.dstack([rgb, alpha]), "RGBA")
    return rgba, "white-fallback"


def process(path: Path, bias_x: float, bias_y: float) -> tuple[Image.Image, str, tuple]:
    rgba, strategy = alpha_of(path)
    alpha = np.asarray(rgba)[:, :, 3]
    rows = np.nonzero(alpha.max(axis=1) > ALPHA_FLOOR)[0]
    cols = np.nonzero(alpha.max(axis=0) > ALPHA_FLOOR)[0]
    if rows.size == 0 or cols.size == 0:
        raise SystemExit(f"{path.name}: no visible pixels")
    top, bottom = int(rows[0]), int(rows[-1]) + 1
    left, right = int(cols[0]), int(cols[-1]) + 1
    trimmed = rgba.crop((left, top, right, bottom))

    width, height = trimmed.size
    side = int(round(max(width, height) * (1 + MARGIN * 2)))
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    offset_x = (side - width) // 2 + int(round(side * bias_x))
    offset_y = (side - height) // 2 + int(round(side * bias_y))
    offset_x = max(0, min(offset_x, side - width))
    offset_y = max(0, min(offset_y, side - height))
    canvas.paste(trimmed, (offset_x, offset_y))
    face = canvas.resize((TARGET, TARGET), Image.LANCZOS)
    return face, strategy, (left, top, right, bottom, width, height)


def main() -> None:
    parser = argparse.ArgumentParser(description="Build the orb's seven face images.")
    parser.add_argument("source_dir", type=Path, help="directory containing the original PNGs")
    source_dir = parser.parse_args().source_dir
    if not source_dir.is_dir():
        parser.error(f"source directory does not exist: {source_dir}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    faces = {}
    total = 0
    for key, (filename, bias_x, bias_y) in SRC.items():
        src = source_dir / filename
        if not src.exists():
            print(f"{key:8} skipped (no {src.name})")
            continue
        face, strategy, geom = process(src, bias_x, bias_y)
        out = OUT_DIR / f"{key}.png"
        face.save(out, optimize=True)
        faces[key] = face
        total += out.stat().st_size
        print(f"{key:8} {strategy:14} crop {geom[4]}x{geom[5]} -> {out.stat().st_size // 1024} KB")

    shown = [key for key in ("think", "running", "done", "wait", "error", "idle", "offline") if key in faces]
    board = Image.new("RGBA", (TARGET * len(shown) + 20 * (len(shown) + 1), TARGET + 40), (36, 38, 44, 255))
    for index, key in enumerate(shown):
        board.alpha_composite(faces[key], (20 + index * (TARGET + 20), 20))
    PREVIEW.parent.mkdir(parents=True, exist_ok=True)
    board.save(PREVIEW)
    print(f"total {total // 1024} KB; preview -> {PREVIEW}")


if __name__ == "__main__":
    main()
