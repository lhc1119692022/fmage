"""Bind only the intended mask and expose native provider results without correction."""
from __future__ import annotations

import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest import mock

from PIL import Image, ImageDraw

from test_nano_banana_3 import AnnotationSession, binding_of, make_mask, nb3_args, png_bytes, transport


def response(*images: bytes) -> dict:
    parts = [{"inlineData": {"data": base64.b64encode(data).decode("ascii")}} for data in images]
    return {"candidates": [{"content": {"parts": parts}}]}


class NativeHardMaskTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.base = self.root / "base.png"
        self.mask = self.root / "mask.png"
        self.output = self.root / "direct"
        self.args = nb3_args("edit", self.root / "cache", "--image", str(self.base), "--mask", str(self.mask))
        self.enterContext(mock.patch.dict(os.environ, {"FMAGE_DIRECT_OUTPUT_DIR": str(self.output)}))
        self.enterContext(mock.patch.object(transport, "api_key", return_value="offline"))

    def test_explicit_jpeg_and_transparent_reply_keep_their_bytes_and_dimensions(self):
        self.base.write_bytes(png_bytes())
        make_mask(self.mask)
        self.args.output_format = "jpeg"
        jpeg = BytesIO()
        Image.new("RGB", (32, 32), "blue").save(jpeg, "JPEG")
        transparent = BytesIO()
        Image.new("RGBA", (72, 72), (4, 5, 6, 7)).save(transparent, "PNG")
        originals = [jpeg.getvalue(), transparent.getvalue()]
        with mock.patch.object(transport, "json_request", return_value=response(*originals)) as send:
            result = transport.run_request(self.args, [str(self.base)])
        config = send.call_args.args[1]["generationConfig"]
        self.assertEqual(config["responseFormat"]["image"]["mimeType"], "IMAGE_JPEG")
        paths = [Path(path) for path in result["images"]]
        self.assertEqual([path.suffix for path in paths], [".jpg", ".png"])
        self.assertEqual([path.read_bytes() for path in paths], originals)
        self.assertEqual([(m["width"], m["height"]) for m in result["image_metadata"]], [(32, 32), (72, 72)])

    def test_sidebar_checks_the_actual_base_and_mask_canvas_before_submission(self):
        self.base.write_bytes(png_bytes())
        make_mask(self.mask, (32, 32))
        with mock.patch.dict(os.environ, {"FMAGE_MASK_BASE_SHA256": binding_of(self.base)["sha256"]}), \
             mock.patch.object(transport, "json_request") as send:
            with self.assertRaisesRegex(ValueError, "mask must match"):
                transport.run_request(self.args, [str(self.base)])
            make_mask(self.mask)
            self.base.write_bytes(png_bytes(color=(255, 0, 0)))
            with self.assertRaisesRegex(ValueError, "no longer matches Image 1"):
                transport.run_request(self.args, [str(self.base)])
            send.assert_not_called()


class SidebarToOutputTests(unittest.TestCase):
    def setUp(self):
        self.session = AnnotationSession("gemini-nano-banana-3", transport="gemini-generate-content")
        self.addCleanup(self.session.close)
        self.base = self.session.data_home / "ball.png"
        self.original = Image.new("RGB", (128, 128), "white")
        ImageDraw.Draw(self.original).ellipse((60, 60, 116, 116), fill="orange")
        self.original.save(self.base)
        self.config = self.session.data_home / "providers.json"
        self.configure("https://example.invalid")

    def configure(self, url):
        config = json.loads(self.config.read_text(encoding="utf-8"))
        config["providers"]["test"].update(base_url=url, api_key="offline")
        self.config.write_text(json.dumps(config), encoding="utf-8")

    def call(self, **options):
        return self.session.call("tools/call", {"name": "edit_image", "arguments": {
            "prompt": "make the ball blue", "images": [str(self.base)], "dry_run": True, **options,
        }})

    def test_equal_shape_and_nearly_identical_fingerprint_do_not_authorize_a_mask(self):
        old = self.session.data_home / "old.png"
        changed = self.original.copy()
        changed.putpixel((0, 0), (254, 254, 254))
        changed.save(old)
        for index, binding in enumerate((None, {"fingerprint": binding_of(self.base)["fingerprint"]}, binding_of(old))):
            layer = self.session.add_layer("mask", self.original.size, binding=binding, entry_id=f"oldmask{index}")
            make_mask(layer, self.original.size)
        result = self.call()["result"]["structuredContent"]
        self.assertTrue(result["annotation_waiting_not_matched"])
        self.assertNotIn("mask", result)
        self.assertNotIn("annotation_applied", result)

    def test_mask_digest_mismatch_refuses_the_edit(self):
        layer = self.session.add_layer("mask", self.original.size, binding={**binding_of(self.base), "maskSha256": "0" * 64})
        make_mask(layer, self.original.size)
        result = self.call()
        self.assertIn("error", result)
        self.assertIn("hard mask has changed", json.dumps(result))

    def test_batch_only_attaches_to_jobs_with_the_matching_first_image(self):
        layer = self.session.add_layer("mask", self.original.size, binding=binding_of(self.base))
        make_mask(layer, self.original.size)
        other = self.session.data_home / "other.png"
        changed = self.original.copy()
        changed.putpixel((0, 0), (254, 254, 254))
        changed.save(other)
        response = self.session.call("tools/call", {"name": "edit_image_batch", "arguments": {
            "jobs": [{"prompt": "blue", "images": [str(self.base)]},
                     {"prompt": "orange", "images": [str(other), str(self.base)]},
                     {"prompt": "green", "images": [str(self.base), str(other)]}],
            "dry_run": True, "verbose": True,
        }})
        jobs = response["result"]["structuredContent"]["job_statuses"]
        self.assertEqual([job.get("annotation_applied") for job in jobs], ["mask", None, "mask"])
        self.assertIsNone(json.loads(layer.with_name("meta.json").read_text(encoding="utf-8"))["consumedAt"])

    def test_sidebar_sends_the_correct_selection_and_keeps_even_out_of_mask_changes(self):
        layer = self.session.add_layer("mask", self.original.size, binding=binding_of(self.base))
        make_mask(layer, self.original.size, box=(55, 55, 110, 120))
        requests = []
        # The local stub changes every pixel, including the exposed orange rim.
        provider_image = png_bytes(self.original.size, (0, 0, 255))
        reply = json.dumps(response(provider_image)).encode()

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["content-length"]))))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(reply)

            def log_message(self, *args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            self.configure(f"http://127.0.0.1:{server.server_port}")
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                result = self.call(dry_run=False, timeout=10)["result"]
            finally:
                server.shutdown()
                thread.join(timeout=5)
        self.assertFalse(result.get("isError"), result)
        self.assertEqual(len(requests), 1)
        parts = requests[0]["contents"][0]["parts"]
        self.assertEqual([part["imageMetadata"]["referenceType"] for part in parts[:2]], ["BASE_IMAGE", "MASK"])
        self.assertEqual(base64.b64decode(parts[0]["inlineData"]["data"]), self.base.read_bytes())
        with Image.open(BytesIO(base64.b64decode(parts[1]["inlineData"]["data"]))) as sent, Image.open(layer) as saved:
            self.assertEqual(sent.size, saved.size)
            self.assertEqual(sent.tobytes(), saved.tobytes())
            self.assertEqual(sent.getpixel((109, 89)), 255)
            self.assertEqual(sent.getpixel((110, 89)), 0)
        content = result["structuredContent"]
        self.assertEqual(content["annotation_applied"], "mask")
        self.assertNotIn("hard_mask", content)
        manifest = json.loads(Path(content["manifest"]).read_text(encoding="utf-8"))
        self.assertNotIn("hard_mask", manifest)
        self.assertEqual(Path(manifest["mask"]), layer)
        self.assertTrue(json.loads(layer.with_name("meta.json").read_text(encoding="utf-8"))["consumedAt"])
        self.assertEqual(self.original.getpixel((110, 89)), (255, 165, 0))
        self.assertEqual(Path(content["images"][0]).read_bytes(), provider_image)


if __name__ == "__main__":
    unittest.main()
