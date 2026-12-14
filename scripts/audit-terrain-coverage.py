"""Offline map 28 audit. Flag walkable regions with no visible terrain at either zoom."""
import argparse
import hashlib
import io
import json
import subprocess
from functools import lru_cache
from pathlib import Path

from PIL import Image, ImageChops


def artwork(image, ocean):
    # Transparent RGB values are invisible. Match the renderer's shared ocean.
    base = Image.new("RGB", image.size, tuple(ocean))
    visible = base.copy()
    visible.paste(image, mask=image.getchannel("A"))
    return ImageChops.difference(visible, base).getbbox() is not None


def audit(root, bundle, walking):
    root = root.resolve()
    if (bundle["mapId"], bundle["plane"], bundle["tileSize"]) != (28, 0, 256):
        raise ValueError("Expected surface terrain for map 28, plane 0")
    grid = bundle["provenance"]["grid"]
    ocean = bundle["oceanColour"]
    tiles = {(t["x"], t["y"]): t for t in bundle["tiles"]}
    pages = {(p["x"], p["y"]): p for p in bundle["pages"]}

    def decode(entry):
        path = (root / entry["path"]).resolve()
        if not path.is_relative_to(root) or path != root / entry["path"]:
            raise ValueError("Unsafe terrain path")
        data = path.read_bytes()
        if len(data) != entry["bytes"] or hashlib.sha256(data).hexdigest() != entry["sha256"]:
            raise ValueError("Terrain integrity mismatch: " + entry["path"])
        with Image.open(io.BytesIO(data)) as image:
            if image.size != (256, 256):
                raise ValueError("Unexpected terrain dimensions")
            return image.convert("RGBA")

    @lru_cache(maxsize=16)
    def page_image(key):
        return decode(pages[key])

    issues = []
    checked = 0
    for chunk, status, count, *_ in walking["regions"]:
        checked += 1
        x, y = divmod(int(chunk), 256)
        column, row = x - grid["minRegionX"], grid["maxRegionY"] - y
        missing = []
        tile = tiles.get((x, y))
        if not tile or not artwork(decode(tile), ocean):
            missing.append("native")
        key = column // 4, row // 4
        page = pages.get(key)
        left, top = column % 4 * 64, row % 4 * 64
        if (not page or {"x": x, "y": y} not in page["regions"]
                or not artwork(page_image(key).crop((left, top, left + 64, top + 64)), ocean)):
            missing.append("overview")
        if missing:
            issues.append({"chunk": str(chunk), "status": status, "walkable": count, "missingArtwork": missing})
    if not checked:
        raise ValueError("No walkable surface regions in input")
    return {"checked": checked, "issues": issues}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path, help="terrain.optimized-*/manifest.json inside the asset root")
    parser.add_argument("--walking", type=Path, help="Audit all positive collision rows, including isolated regions")
    args = parser.parse_args()
    bundle = json.loads(args.manifest.read_bytes())
    if args.walking:
        walking = {"regions": [r for r in json.loads(args.walking.read_bytes())["regions"] if r[2] > 0]}
    else:
        walking = json.loads(subprocess.check_output(["node", Path(__file__).with_name("terrain-surface.mjs")]))
        if walking["grid"] != [bundle["provenance"]["grid"][k] for k in ("minRegionX", "maxRegionY", "columns", "rows")]:
            raise ValueError("Terrain and selected dataset use different grids")
    result = audit(args.manifest.resolve().parent.parent, bundle, walking)
    print(json.dumps(result, indent=2))
    raise SystemExit(int(bool(result["issues"])))
