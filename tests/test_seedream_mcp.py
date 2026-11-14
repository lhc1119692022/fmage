from __future__ import annotations

import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import unittest

from PIL import Image
from test_annotation_autoload import AnnotationSession, binding_of

ROOT = Path(__file__).resolve().parents[1]


class SeedreamMcpTests(unittest.TestCase):
    def config(self, root, platform="seedream-apimart", model="seedream-5-0-pro", base="https://example.invalid", **fields):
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

    def test_three_routes_defaults_and_no_implicit_quality_tier(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for platform in ["seedream-ark", "seedream-apimart", "seedream-seedrouter"]:
                config = self.config(root, platform=platform)
                result = self.call(config, "generate_image", {"prompt": "high quality image", "dry_run": True, "verbose": True})
                request = result["request"]
                self.assertEqual(request["size"], "2K")
                self.assertEqual(request["output_format"], "png")
                self.assertFalse(request["watermark"])
                self.assertEqual(request["background"], "opaque")
                self.assertNotIn("quality", request)
                self.assertFalse(any("Mapped" in warning for warning in result.get("warnings", [])))
                self.assertIn("/api/v3/" if platform == "seedream-ark" else "/v1/", result["endpoint"])

    def test_explicit_size_tier_and_capability_guards(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = self.config(root)
            result = self.call(config, "generate_image", {"prompt": "image 16:9", "aspect": "16:9", "resolution": "4K",
                "resolution_user_requested": True, "dry_run": True, "verbose": True})
            self.assertEqual(result["request"]["size"], "16:9")
            self.assertEqual(result["request"]["resolution"], "2K")
            self.assertTrue(any("down to 2K" in warning for warning in result.get("warnings", [])))
            result = self.call(config, "generate_image", {"prompt": "image", "size": "1920x1080", "resolution": "4K",
                "resolution_user_requested": True, "dry_run": True, "verbose": True})
            self.assertEqual(result["request"]["size"], "1920x1080")
            self.assertNotIn("resolution", result["request"])
            for field in [{"quality": "max", "quality_user_requested": True}, {"thinking_level": "high", "thinking_level_user_requested": True},
                          {"response_format": "b64_json"}, {"max_images": 20}]:
                self.call(config, "generate_image", {"prompt": "image", "dry_run": True, **field}, expect_error=True)
            transparent = self.call(config, "generate_image", {"prompt": "image", "background": "transparent",
                "output_format": "jpeg", "output_format_user_requested": True, "dry_run": True, "verbose": True})
            self.assertEqual(transparent["request"]["background"], "transparent")
            self.assertEqual(transparent["request"]["output_format"], "png")
            self.assertTrue(any("transparency requires PNG" in warning for warning in transparent.get("warnings", [])))
            config = self.config(root, model="seedream-5-0-lite")
            self.call(config, "generate_image", {"prompt": "image", "dry_run": True}, expect_error=True)
            config = self.config(root, platform="seedream-ark", model="ep-20261110-alpha", model_family="seedream-5.0-pro")
            result = self.call(config, "generate_image", {"prompt": "image", "dry_run": True, "verbose": True})
            self.assertEqual(result["request"]["model"], "ep-20261110-alpha")

    def test_sidebar_flatten_reaches_seedream_without_prompt_changes(self):
        session = AnnotationSession("seedream-5-0-pro", transport="seedream-apimart")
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

    def test_decomposition_publication_preserves_layers_and_latest(self):
        data = io.BytesIO()
        Image.new("RGBA", (512, 512), (20, 40, 60, 70)).save(data, "PNG")
        image_bytes = data.getvalue()
        posts = []
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                posts.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                body = json.dumps({"code": 200, "data": [{"task_id": "task-layer", "status": "submitted"}]}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def do_GET(self):
                if self.path == "/v1/tasks/task-layer":
                    base = f"http://127.0.0.1:{self.server.server_port}"
                    body = json.dumps({"code": 200, "data": {"id": "task-layer", "status": "completed", "result": {"images": [{
                        "url": [base + "/base.png", base + "/layer.png"],
                        "layers": [{"z_index": 0}, {"z_index": 1, "name": "item", "bounding_box": {"absolute": [1, 2, 200, 300]}}]}]}}}).encode()
                    mime = "application/json"
                else:
                    body, mime = image_bytes, "image/png"
                self.send_response(200)
                self.send_header("Content-Type", mime)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def log_message(self, *args):
                pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                image = root / "source.png"
                image.write_bytes(image_bytes)
                config = self.config(root, model="seedream-5-5", base=f"http://127.0.0.1:{server.server_port}")
                result = self.call(config, "decompose_image", {"images": [str(image)], "max_images": 5, "text_recognition": True})
                self.assertEqual(len(posts), 1)
                self.assertNotIn("prompt", posts[0])
                self.assertNotIn("background", posts[0])
                self.assertEqual(result["layer_count"], 1)
                self.assertEqual(result["command"], "decompose")
                self.assertEqual(result["layers"][1]["path"], result["images"][1])
                self.assertTrue(all(Path(layer["path"]).is_file() for layer in result["layers"]))
                with Image.open(result["images"][1]) as layer:
                    self.assertEqual(layer.mode, "RGBA")
                manifest = json.loads(Path(result["manifest"]).read_text())
                self.assertEqual(manifest["layers"][1]["name"], "item")
                self.assertFalse((root / "cache/latest.json").exists())
                self.assertNotIn("generation_retry", result)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
