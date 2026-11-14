from __future__ import annotations

import base64
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import seedream_models as models
import seedream_transport as transport


def png(size=(512, 512), alpha=False):
    output = io.BytesIO()
    Image.new("RGBA" if alpha else "RGB", size, (20, 40, 60, 100) if alpha else (20, 40, 60)).save(output, "PNG")
    return output.getvalue()


class ModelTests(unittest.TestCase):
    def test_version_and_tier_recognition(self):
        accepted = {
            "doubao-seedream-5-0-pro-260628": "seedream-5.0-pro",
            "vendor/doubao_5_0_Pro_fast-channel": "seedream-5.0-pro",
            "SEEDREAM 5.0 PRO": "seedream-5.0-pro",
            "doubao-5.5": "seedream-5.5",
            "vendor/seedream-5-5-channel": "seedream-5.5",
        }
        for name, family in accepted.items():
            with self.subTest(name=name):
                self.assertEqual(models.model_family(name), family)
        for name in ["seedream-5.50", "seedream-5-50", "seedream-5.0.1-pro", "seedream-5-0-1-pro",
                     "seedream-5.0-1-pro", "seedream-5-5-pro", "seedream-5-0", "seedream-5-0-flash",
                     "seedream-5.0-pro-lite", "seedream-5-0-pro-preview", "seedream-5.5-5.0",
                     "doubao-seedream-5-0-260128", "seedream-4.5-pro", "not-seedreamish-5.5"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                models.model_family(name)

    def test_explicit_family_only_fills_opaque_identity(self):
        self.assertEqual(models.model_family("ep-20261110-alpha", "seedream-5.0-pro"), "seedream-5.0-pro")
        for name in ["seedream-5-0-lite", "seedream-5.50", "seedream-5.5", "doubao-seedream-5-0-260128"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                models.model_family(name, "seedream-5.0-pro")
        with self.assertRaises(ValueError):
            models.model_capability("seedream-5-5", transport="seedream-ark")

    def test_canvas_tiers_and_exact_pixels(self):
        self.assertEqual(models.resolve_canvas()["payload"], {"size": "2K"})
        self.assertEqual(models.resolution_tier("4K")[0], "2K")
        self.assertEqual(models.resolution_tier("1.7K")[0], "1.5K")
        self.assertEqual(models.resolution_tier("1.2K")[0], "1K")
        with self.assertRaises(ValueError):
            models.resolution_tier("512px")
        exact = models.resolve_canvas(size="1920x1080", resolution="4K", aspect="1:1")
        self.assertEqual(exact["payload"], {"size": "1920x1080"})
        self.assertIsNone(exact["requested_resolution"])
        for size in ["512x512", "4096x4096", "50000x30", "0x1920", "0x0"]:
            with self.subTest(size=size), self.assertRaises(ValueError):
                models.resolve_canvas(size=size)
        self.assertEqual(models.validate_pixels(3840, 240), "3840x240")
        with self.assertRaises(ValueError):
            models.validate_pixels(5000, 200)

    def test_tiers_do_not_become_pixels(self):
        for platform in ["seedream-ark", "seedream-seedrouter"]:
            result = models.resolve_canvas(aspect="16:9", resolution="4K", transport=platform, prompt="照片 16:9")
            self.assertEqual(result["payload"], {"size": "2K"})
            self.assertEqual(result["reference_size"], "2816x1584")
            self.assertTrue(result["warnings"])
            with self.assertRaises(ValueError):
                models.resolve_canvas(aspect="16:9", transport=platform, prompt="square photo")
        result = models.resolve_canvas(aspect="16:9", resolution="1.5K", transport="seedream-apimart")
        self.assertEqual(result["payload"], {"size": "16:9", "resolution": "1.5K"})
        with self.assertRaises(ValueError):
            models.resolve_canvas(size="1920x1080", decompose=True)
        self.assertEqual(models.resolve_canvas(size="auto", decompose=True)["payload"], {"size": "auto"})

    def test_js_python_classification_parity(self):
        cases = ["seedream-5-0-pro", "doubao-5.5", "doubao-seedream-5-0-pro-260628", "seedream-5.50",
                 "seedream-5-0-1-pro", "seedream-5-0-pro-lite", "seedream-5.5-pro", "seedream-5.5-5.0"]
        code = "import {seedreamModelFamily as f} from './mcp/seedream-models.mjs';console.log(JSON.stringify(" + json.dumps(cases) + ".map(x=>{try{return f(x)}catch{return null}})))"
        result = subprocess.run(["node", "--input-type=module", "-e", code], cwd=ROOT, capture_output=True, text=True, check=True)
        expected = []
        for name in cases:
            try:
                expected.append(models.model_family(name))
            except ValueError:
                expected.append(None)
        self.assertEqual(json.loads(result.stdout), expected)


class TransportTests(unittest.TestCase):
    def args(self, root, platform="seedream-apimart", command="generate", model=None, *extra):
        return transport.build_parser().parse_args([command, "--transport", platform, "--base-url", "https://provider.invalid",
            "--model", model or "seedream-5-0-pro", "--output-dir", str(root), "--prompt", "An image 16:9", *extra])

    def test_platform_defaults_and_carrier_encoding_separation(self):
        with tempfile.TemporaryDirectory() as root:
            for platform in models.TRANSPORTS:
                args = self.args(root, platform)
                payload, canvas, _ = transport.build_payload(args)
                self.assertEqual(payload["size"], "2K")
                self.assertEqual(payload["output_format"], "png")
                self.assertFalse(payload["watermark"])
                self.assertEqual(payload["background"], "opaque")
                self.assertEqual(payload["optimize_prompt_options"], {"mode": "standard"})
                self.assertEqual("response_format" in payload, platform == "seedream-ark")
                args.response_format = "b64_json"
                if platform == "seedream-ark":
                    self.assertEqual(transport.build_payload(args)[0]["response_format"], "b64_json")
                else:
                    with self.assertRaises(ValueError):
                        transport.build_payload(args)

    def test_explicit_transparency_is_forwarded_and_jpeg_is_adapted_to_png(self):
        with tempfile.TemporaryDirectory() as root:
            for platform in models.TRANSPORTS:
                args = self.args(root, platform)
                args.background = "transparent"
                args.output_format = "jpeg"
                payload, canvas, _ = transport.build_payload(args)
                self.assertEqual(payload["background"], "transparent")
                self.assertEqual(payload["output_format"], "png")
                self.assertTrue(any("transparency requires PNG" in warning for warning in canvas["warnings"]))
            args = self.args(root, "seedream-apimart", model="seedream-5-5")
            args.background = "transparent"
            self.assertEqual(transport.build_payload(args)[0]["background"], "transparent")

    def test_reference_conversion_and_router_rejection(self):
        with tempfile.TemporaryDirectory() as root:
            image = Path(root) / "image-without-extension"
            image.write_bytes(png())
            args = self.args(root, command="edit")
            args.image = [str(image), "https://reference.invalid/image.png"]
            with patch.object(transport, "download_image", return_value=png()) as download:
                payload, _, _ = transport.build_payload(args)
            self.assertEqual(len(payload["image_urls"]), 2)
            self.assertTrue(all(value.startswith("data:image/png;base64,") for value in payload["image_urls"]))
            self.assertEqual(download.call_count, 1)
            self.assertNotIn("base64", json.dumps(transport.safe_request(payload)))
            args.transport = "seedream-seedrouter"
            with self.assertRaisesRegex(ValueError, "public reference URLs"):
                transport.build_payload(args)
            args.image = ["https://reference.invalid/image.png"]
            self.assertEqual(transport.build_payload(args)[0]["image"], args.image[0])
            args.image *= 11
            with self.assertRaises(ValueError):
                transport.build_payload(args)

    def test_flatten_annotation_preserves_original_and_prompt(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / "source.png"
            source.write_bytes(png())
            layer = Path(root) / "layer.png"
            Image.new("RGBA", (512, 512), (255, 0, 0, 128)).save(layer)
            args = self.args(root, command="edit")
            args.image, args.flatten_markup = [str(source)], str(layer)
            payload, _, _ = transport.build_payload(args)
            self.assertEqual(payload["prompt"], args.prompt)
            data = base64.b64decode(payload["image_urls"][0].split(",", 1)[1])
            with Image.open(io.BytesIO(data)) as image:
                self.assertEqual(image.size, (512, 512))
                self.assertGreater(image.getpixel((0, 0))[0], 100)
            self.assertEqual(source.read_bytes(), png())

    def test_decomposition_controls_and_optional_prompt(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / "source.png"
            source.write_bytes(png())
            args = self.args(root, command="decompose", model="seedream-5-5")
            args.image, args.prompt = [str(source)], None
            payload, _, _ = transport.build_payload(args)
            self.assertNotIn("prompt", payload)
            self.assertNotIn("background", payload)
            self.assertEqual(payload["layer_decomposition_options"], {"max_images": 30, "text_recognition": False})
            args.max_images, args.text_recognition = 5, True
            self.assertEqual(transport.build_payload(args)[0]["layer_decomposition_options"]["max_images"], 5)
            args.model = "seedream-5-0-pro"
            with self.assertRaises(ValueError):
                transport.build_payload(args)
            args.max_images, args.text_recognition = None, False
            self.assertNotIn("layer_decomposition_options", transport.build_payload(args)[0])
            args.image *= 2
            with self.assertRaises(ValueError):
                transport.build_payload(args)

    def test_async_query_and_layer_metadata(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {"FMAGE_ACTIVE_API_KEY": "test-seedream-key"}, clear=False):
            source = Path(root) / "input.png"
            source.write_bytes(png())
            args = self.args(root, command="decompose", model="seedream-5-5")
            args.image = [str(source)]
            response = {"code": 200, "data": {"id": "task-one", "status": "completed", "result": {"images": [{
                "url": ["https://cdn.invalid/base.png", "https://cdn.invalid/layer.png"],
                "layers": [{"z_index": 0}, {"z_index": 1, "name": "subject", "bounding_box": {"absolute": [1, 2, 20, 30]}}]}]}}}
            calls = []
            def http(url, key, payload=None):
                calls.append((url, payload))
                return {"code": 200, "data": [{"task_id": "task-one", "status": "submitted"}]} if payload is not None else response
            with patch.object(transport, "http_json", side_effect=http), patch.object(transport, "download_image", side_effect=[png(), png(alpha=True)]):
                result = transport.run(args)
            self.assertEqual(sum(payload is not None for _, payload in calls), 1)
            self.assertEqual(len(calls), 2)
            self.assertEqual(result["layer_count"], 1)
            self.assertEqual(result["layers"][1]["name"], "subject")
            self.assertEqual(result["layers"][1]["bounding_box"]["absolute"], [1, 2, 20, 30])
            with Image.open(result["images"][1]) as image:
                self.assertEqual(image.mode, "RGBA")
            saved = Path(result["checkpoint"]).read_text()
            self.assertNotIn("test-seedream-key", saved)
            self.assertNotIn("data:image", saved)

    def test_failed_download_recovery_preserves_identity_and_never_posts(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {"FMAGE_ACTIVE_API_KEY": "test-seedream-key"}, clear=False):
            args = self.args(root)
            response = {"code": 200, "data": {"id": "task-one", "status": "completed", "result": {"images": [{"url": ["https://cdn.invalid/image.png"]}]}}}
            with patch.object(transport, "http_json", return_value=response), patch.object(transport, "download_image", side_effect=TimeoutError("CDN timeout")):
                with self.assertRaises(transport.TransportFailure) as failure:
                    transport.run(args)
            self.assertEqual(failure.exception.context["stage"], "download_failed")
            args.command, args.remote_task_id, args.model = "recover", "task-one", "seedream-5-5"
            with patch.object(transport, "http_json") as http, patch.object(transport, "download_image", return_value=png()):
                result = transport.run(args)
            http.assert_not_called()
            self.assertEqual(result["model"], "seedream-5-0-pro")
            self.assertFalse(result["generation_resubmitted"])
            args.base_url = "https://different.invalid"
            with self.assertRaisesRegex(ValueError, "original service"):
                transport.run(args)

    def test_submission_uncertain_is_checkpointed_without_replay(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {"FMAGE_ACTIVE_API_KEY": "test-seedream-key"}, clear=False):
            args = self.args(root)
            with patch.object(transport, "http_json", side_effect=TimeoutError("submission interrupted")) as http:
                with self.assertRaises(transport.TransportFailure) as error:
                    transport.run(args)
            self.assertEqual(http.call_count, 1)
            self.assertEqual(error.exception.context["stage"], "submission_uncertain")
            self.assertIsNone(error.exception.context["remote_task_id"])
            args.command, args.remote_task_id = "recover", error.exception.context["recovery_id"]
            with patch.object(transport, "http_json") as http:
                with self.assertRaises(transport.TransportFailure):
                    transport.run(args)
            http.assert_not_called()

    def test_ark_sync_base64_and_router_output_schema(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {"FMAGE_ACTIVE_API_KEY": "test-seedream-key"}, clear=False):
            args = self.args(root, "seedream-ark")
            response = {"data": [{"b64_json": base64.b64encode(png()).decode()}]}
            with patch.object(transport, "http_json", return_value=response) as http:
                result = transport.run(args)
            self.assertEqual(http.call_count, 1)
            self.assertTrue(Path(result["images"][0]).exists())
            self.assertNotIn("b64_json", json.dumps(result["provider_response_metadata"]))
        rows = transport.response_rows({"status": "completed", "output": {"data": [{"url": "https://cdn.invalid/image.png"}]}}, "seedream-seedrouter")
        self.assertEqual(rows[0]["url"], "https://cdn.invalid/image.png")
        rows = transport.response_rows({"status": "success", "result": {"images": [{"url": ["https://cdn.invalid/image.png"]}]}}, "seedream-apimart")
        self.assertEqual(len(rows), 1)


if __name__ == "__main__":
    unittest.main()
