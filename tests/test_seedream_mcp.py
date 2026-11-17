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
            self.assertEqual(request["size"], "2K")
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
            self.call(config, "generate_image", {"prompt": "image", "size": "3200x3200",
                "resolution_user_requested": True, "dry_run": True}, expect_error=True)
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
            self.assertEqual(result["request"]["size"], "2K")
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


if __name__ == "__main__":
    unittest.main()
