"""Small offline checks for selection, transparency, integrity and publication."""
import importlib.util
import io
import json
import shutil
from pathlib import Path
import sys
import tempfile
import unittest

from PIL import Image

REPO = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("terrain_exporter", REPO / "scripts/build-terrain-assets.py")
exporter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(exporter)
audit_spec = importlib.util.spec_from_file_location("terrain_coverage", REPO / "scripts/audit-terrain-coverage.py")
coverage = importlib.util.module_from_spec(audit_spec)
audit_spec.loader.exec_module(coverage)
coarse_spec = importlib.util.spec_from_file_location("terrain_underlay", REPO / "scripts/build-terrain-underlay.py")
underlay = importlib.util.module_from_spec(coarse_spec)
coarse_spec.loader.exec_module(underlay)


class TerrainExporterTests(unittest.TestCase):
    def setUp(self):
        (REPO / ".local").mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(prefix="test-terrain-export-", dir=REPO / ".local")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def source(self, relative, image):
        file = self.root / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        image.save(file, "PNG")
        data = file.read_bytes()
        return {"x": 29, "y": 71, "path": relative, "bytes": len(data), "sha256": exporter.digest(data), "status": "rendered"}

    def test_coverage_checks_native_and_correct_inverted_overview_cell_independently(self):
        ocean = (96, 118, 154)
        self.assertFalse(coverage.artwork(Image.new("RGBA", (10, 10), (200, 12, 5, 0)), ocean))
        self.assertFalse(coverage.artwork(Image.new("RGBA", (10, 10), ocean + (255,)), ocean))
        page = Image.new("RGBA", (256, 256), ocean + (255,))
        page.putpixel((64, 128), (1, 2, 3, 255))
        overview = self.source("overview.webp", page)
        overview.update(x=6, y=6, regions=[{"x": 54, "y": y} for y in [45, 46]])
        native = self.source("coast.webp", Image.new("RGBA", (256, 256), "black"))
        native.update(x=54, y=46)
        bundle = {"mapId": 28, "plane": 0, "tileSize": 256, "oceanColour": ocean, "pages": [overview],
                  "tiles": [native], "provenance": {"grid": {"minRegionX": 29, "maxRegionY": 71}}}
        walking = {"regions": [["13869", "decoded", 653], ["13870", "decoded", 1413]]}
        result = coverage.audit(self.root, bundle, walking)
        self.assertEqual(result["checked"], 2)
        self.assertEqual([(r["chunk"], r["missingArtwork"]) for r in result["issues"]],
                         [("13869", ["native"]), ("13870", ["overview"])])
        (self.root / native["path"]).write_bytes(b"altered")
        with self.assertRaisesRegex(ValueError, "integrity mismatch"):
            coverage.audit(self.root, bundle, walking)

    def test_deck_restoration_is_limited_to_reviewed_inputs_and_survives_downsampling(self):
        image = Image.new("RGBA", (256, 256))
        record = {"path": "terrain/28/2/0_58_54.png", "sha256": "0" * 64}
        exporter.restore_deck(image, record)
        self.assertIsNone(image.getbbox())
        record["sha256"] = "1eba319e8b8cadcc73e3ed3608773c9eb2b2ff1c30b84bc2d0f735e883a58df9"
        exporter.restore_deck(image, record)
        self.assertEqual(record["upperFloorCorrection"]["region"], 14902)
        self.assertEqual(image.getbbox(), (0, 52, 20, 120))
        self.assertEqual(image.getpixel((4, 72)), (101, 69, 38, 255))
        self.assertTrue(coverage.artwork(image.resize((64, 64), Image.Resampling.BILINEAR), [96, 118, 154]))

    def test_near_empty_community_uses_certified_cache_and_preserves_black_cache_floors(self):
        community = self.source("terrain/28/2/0_29_71.png", Image.new("RGBA", (256, 256), "black"))
        cache = self.source("terrain.cache-fixture/28/2/0_29_71.png", Image.new("RGBA", (256, 256), "black"))
        image, selected, rejected = exporter.select_image(self.root, [(community, "community"), (cache, "cache")])
        self.assertEqual(selected["source"], "cache")
        self.assertEqual(image.getpixel((0, 0)), (0, 0, 0, 255))
        self.assertTrue(rejected[0]["rejectedBlank"])
        (self.root / cache["path"]).write_bytes(b"altered")
        with self.assertRaisesRegex(ValueError, "hash mismatch"):
            exporter.select_image(self.root, [(cache, "cache")])

    def test_lossless_preserves_rgba_including_transparent_rgb_and_lossy_preserves_alpha(self):
        image = Image.new("RGBA", (256, 256), (17, 81, 123, 0))
        image.paste((0, 0, 0, 255), (20, 20, 80, 80))
        image.paste((200, 110, 80, 127), (80, 20, 120, 80))
        data = exporter.encode(image)
        self.assertEqual(Image.open(io.BytesIO(data)).convert("RGBA").tobytes(), image.tobytes())
        for quality in (90, 95, 100):
            decoded = Image.open(io.BytesIO(exporter.encode(image, lossless=False, quality=quality))).convert("RGBA")
            self.assertEqual(decoded.getchannel("A").tobytes(), image.getchannel("A").tobytes())

    def test_build_publishes_verified_manifest_last_with_transparent_page_padding_and_refuses_overwrite(self):
        source = Image.new("RGBA", (256, 256))
        source.paste((120, 60, 10, 255), (0, 0, 128, 256))
        tile = self.source("terrain.cache-fixture/28/2/0_29_71.png", source)
        manifest = {"cacheTerrain": {"mapId": 28, "plane": 0, "zoom": 2, "iconFree": True,
            "layoutComplete": True, "transparentWater": True, "oceanColor": "#60769a",
            "directory": "terrain.cache-fixture/28/2", "tiles": [tile]}}
        manifest_data = exporter.json_bytes(manifest)
        output = self.root / "output"
        exporter.build(self.root, manifest_data, manifest, (29, 71, 1, 1), output)
        bundle_path = next(output.glob("*/manifest.json"))
        bundle = json.loads(bundle_path.read_bytes())
        descriptor = json.loads((bundle_path.parent / "descriptor.json").read_bytes())
        self.assertEqual(descriptor["manifestSha256"], exporter.digest(bundle_path.read_bytes()))
        self.assertEqual(bundle["provenance"]["inputs"][0]["sha256"], tile["sha256"])
        for entry in bundle["tiles"] + bundle["pages"] + [bundle["coarseOverview"]]:
            data = (output / entry["path"]).read_bytes()
            self.assertEqual(entry["sha256"], exporter.digest(data))
            self.assertEqual(entry["bytes"], len(data))
        coarse = bundle["coarseOverview"]
        self.assertEqual((coarse["width"], coarse["height"], coarse["scale"]), (8, 8, 0.0625))
        with Image.open(output / coarse["path"]) as decoded_coarse:
            self.assertEqual(decoded_coarse.size, (8, 8))
        separate = underlay.build(output, str(bundle_path.relative_to(output)), self.root / "separate-underlay")
        self.assertEqual(separate["coarseOverview"], coarse)
        self.assertEqual(bundle["provenance"]["underlayExporterSha256"],
                         exporter.digest((REPO / "scripts/build-terrain-underlay.py").read_bytes()))
        page = Image.open(output / bundle["pages"][0]["path"]).convert("RGBA")
        self.assertEqual(page.getpixel((128, 128)), (0, 0, 0, 0))
        self.assertEqual(page.getpixel((63, 20))[3], 0)
        self.assertEqual(page.getpixel((0, 20)), (120, 60, 10, 255))
        native = Image.open(output / bundle["tiles"][0]["path"]).convert("RGBA")
        self.assertEqual(native.tobytes(), source.tobytes())
        with self.assertRaises(FileExistsError):
            exporter.build(self.root, manifest_data, manifest, (29, 71, 1, 1), output)

    def test_compact_underlay_uses_verified_pages_at_smallest_mip_density(self):
        directory = "terrain.optimized-fixture-0123456789ab"
        page = self.source(f"{directory}/overview/0_0.webp", Image.new("RGBA", (256, 256), (120, 60, 10, 255)))
        page.update(x=0, y=0)
        bundle = {"directory": directory, "oceanColour": [96, 118, 154], "pages": [page],
                  "provenance": {"grid": {"columns": 1, "rows": 1}}}
        manifest_path = f"{directory}/manifest.json"
        data = exporter.json_bytes(bundle)
        (self.root / manifest_path).write_bytes(data)
        output = self.root.parent / (self.root.name + "-coarse")
        output.mkdir()
        self.addCleanup(lambda: shutil.rmtree(output))
        descriptor = underlay.build(self.root, manifest_path, output)
        self.assertEqual(json.loads((output / directory / "coarse-descriptor.json").read_text()), descriptor)
        coarse = descriptor["coarseOverview"]
        self.assertEqual(descriptor["sourceManifestSha256"], exporter.digest(data))
        self.assertEqual((coarse["width"], coarse["height"], coarse["scale"]), (8, 8, 0.0625))
        encoded = (output / coarse["path"]).read_bytes()
        self.assertEqual((coarse["bytes"], coarse["sha256"]), (len(encoded), exporter.digest(encoded)))
        self.assertEqual(Image.open(io.BytesIO(encoded)).getpixel((7, 7)), (120, 60, 10))
        with self.assertRaises(FileExistsError):
            underlay.build(self.root, manifest_path, output)
        (self.root / page["path"]).write_bytes(b"altered")
        with self.assertRaisesRegex(ValueError, "integrity mismatch"):
            underlay.build(self.root, manifest_path, output)


if __name__ == "__main__":
    unittest.main()
