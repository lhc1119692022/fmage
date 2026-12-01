from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from PIL import Image
from test_annotation_autoload import AnnotationSession, binding_of

ROOT = Path(__file__).resolve().parents[1]


class SeedreamMcpTests(unittest.TestCase):
    def config(self, root, platform="seedream", model="seedream-5.5", base="https://example.invalid/v1", **fields):
        config = root / "providers.json"
        config.write_text(json.dumps({"active_providers": ["test"], "cache_dir": str(root / "cache"),
            "output_dir": str(root / "output"), "retry_on_failure": True, "retry_count": 3,
            "providers": {"test": {"transport": platform, "model": model, "base_url": base,
                                    "api_key": "test-seedream-key", **fields}}}), encoding="utf-8")
        return config

    def call(self, config, tool, args, expect_error=False):
        request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}}
        result = subprocess.run(["node", str(ROOT / "mcp/server.mjs")], input=json.dumps(request) + "\n",
            capture_output=True, text=True, encoding="utf-8", check=True, timeout=20,
            env={**os.environ, "FMAGE_CONFIG": str(config), "FMAGE_PYTHON": sys.executable})
        response = json.loads(result.stdout.splitlines()[0])
        if expect_error:
            self.assertTrue("error" in response or response.get("result", {}).get("isError"), response)
            return response
        self.assertNotIn("error", response, response)
        self.assertFalse(response["result"].get("isError"), response)
        return response["result"]["structuredContent"]

    def test_canonical_sync_defaults_and_retired_public_transports(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = self.config(root)
            result = self.call(config, "generate_image", {"prompt": "simple product photo", "dry_run": True, "verbose": True})
            request = result["request"]
            self.assertEqual(result["endpoint"], "https://example.invalid/v1/images/generations")
            self.assertEqual(request["size"], "2048x2048")
            self.assertEqual(request["background"], "opaque")
            self.assertEqual(request["output_format"], "png")
            for unsupported in ("quality", "moderation", "complexity", "output_compression"):
                self.assertNotIn(unsupported, request)
            for old in ("seedream-test", "seedream-ark", "seedream-compat"):
                config = self.config(root, platform=old)
                error = self.call(config, "generate_image", {"prompt": "image", "dry_run": True}, expect_error=True)
                self.assertIn("unsupported transport", json.dumps(error).lower())

    def test_capabilities_and_transparent_png_policy(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = self.config(root, model="opaque-relay-alias")
            result = self.call(config, "generate_image", {"prompt": "single icon, transparent",
                "background": "transparent", "output_format": "png", "quality": "max",
                "quality_user_requested": True, "dry_run": True, "verbose": True})
            self.assertEqual(result["request"]["model"], "opaque-relay-alias")
            self.assertEqual(result["request"]["background"], "transparent")
            self.assertEqual(result["request"]["output_format"], "png")
            self.assertNotIn("quality", result["request"])
            self.assertTrue(any("quality" in item for item in result.get("warnings", [])))
            result = self.call(config, "generate_image", {"prompt": "image", "size": "1920x1080",
                "resolution_user_requested": True, "dry_run": True, "verbose": True})
            self.assertEqual(result["request"]["size"], "1920x1080")
            # Opaque IDs keep the conservative 5.0 Pro range; an invalid size is reverse-mapped, not rejected.
            mapped = self.call(config, "generate_image", {"prompt": "image", "size": "3200x3200",
                "resolution_user_requested": True, "dry_run": True, "verbose": True})
            self.assertEqual(mapped["request"]["size"], "2048x2048")
            self.assertTrue(any("reverse-mapped" in item for item in mapped.get("notes", [])), mapped)
            self.call(config, "generate_svg", {"prompt": "icon", "dry_run": True}, expect_error=True)
            self.call(config, "generate_image", {"prompt": "image", "markup": "not-a-file", "dry_run": True}, expect_error=True)

    def test_async_mode_routes_to_seedream_without_gpt_controls_or_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = self.config(root, async_mode=True)
            status = self.call(config, "get_provider_status", {})
            self.assertTrue(status["async_mode"])
            self.assertEqual(status["generation_retry"], {"enabled": False, "retries": 0})
            self.assertIsNone(status["complexity"]["applied"])
            result = self.call(config, "generate_image", {"prompt": "image", "dry_run": True, "verbose": True})
            self.assertIn("/v1/images/generations?async=true", result["endpoint"])
            self.assertEqual(result["request"]["size"], "2048x2048")
            self.assertTrue(result["remote_async"]["enabled"])
            for unsupported in ("quality", "moderation", "complexity", "output_compression"):
                self.assertNotIn(unsupported, result["request"])
            self.call(config, "decompose_image", {"images": ["nonexistent.png"], "dry_run": True}, expect_error=True)

    def test_sidebar_flatten_reaches_seedream_without_prompt_changes(self):
        session = AnnotationSession("seedream-5.5", transport="seedream")
        try:
            image = session.data_home / "image.png"
            Image.new("RGB", (64, 64), (30, 60, 90)).save(image)
            session.add_layer("flatten", binding=binding_of(image))
            response = session.call("tools/call", {"name": "edit_image", "arguments": {
                "prompt": "change the marked region only", "images": [str(image)], "dry_run": True, "verbose": True}})
            self.assertNotIn("error", response)
            result = response["result"]["structuredContent"]
            self.assertEqual(result["annotation_applied"], "flatten")
            self.assertEqual(result["request"]["prompt"], "change the marked region only")
            self.assertNotIn("markup", result["request"])
        finally:
            session.close()

    def test_aspect_user_requested_and_conflict_handling_via_mcp(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for async_mode in (False, True):
                config = self.config(root, async_mode=async_mode)
                with self.subTest(async_mode=async_mode):
                    # Non-user-requested framing aspect resolves to official 2K pixel size.
                    fallback = self.call(config, "generate_image", {
                        "prompt": "A cute kitten on sunny grass.",
                        "aspect": "3:4",
                        "dry_run": True,
                        "verbose": True,
                    })
                    self.assertEqual(fallback["request"]["size"], "1776x2368")
                    self.assertEqual(fallback["request"]["prompt"], "A cute kitten on sunny grass.")
                    self.assertEqual(fallback.get("notes", []), [])

                    # Explicit user-requested aspect also resolves directly to official pixels.
                    explicit = self.call(config, "generate_image", {
                        "prompt": "A cute kitten on sunny grass.",
                        "aspect": "1:1",
                        "aspect_user_requested": True,
                        "dry_run": True,
                        "verbose": True,
                    })
                    self.assertEqual(explicit["request"]["size"], "2048x2048")
                    self.assertEqual(explicit.get("notes", []), [])

                    # Unambiguous square wording resolves cleanly to 2048x2048.
                    square = self.call(config, "generate_image", {
                        "prompt": "一只可爱的小猫，正方形构图",
                        "aspect": "1:1",
                        "aspect_user_requested": True,
                        "dry_run": True,
                        "verbose": True,
                    })
                    self.assertEqual(square["request"]["size"], "2048x2048")
                    self.assertEqual(square.get("notes", []), [])

                    # Fallback aspect conflicting with explicit prompt ratio honors the prompt ratio.
                    prompt_wins = self.call(config, "generate_image", {
                        "prompt": "A cute kitten, 9:16 portrait.",
                        "aspect": "16:9",
                        "dry_run": True,
                        "verbose": True,
                    })
                    self.assertEqual(prompt_wins["request"]["size"], "1584x2816")
                    self.assertTrue(any("in favor of prompt ratio 9:16" in n for n in prompt_wins.get("notes", [])))

                    # Out-of-range aspect clamps cleanly instead of failing.
                    clamped = self.call(config, "generate_image", {
                        "prompt": "Wide panorama.",
                        "aspect": "20:1",
                        "aspect_user_requested": True,
                        "dry_run": True,
                        "verbose": True,
                    })
                    self.assertEqual(clamped["request"]["size"], "8192x512")
                    self.assertTrue(any("mapped to 16:1" in n for n in clamped.get("notes", [])))


if __name__ == "__main__":
    unittest.main()
