from __future__ import annotations

import base64
from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "tests"))

import banana_models  # noqa: E402
import gemini_generate_content_transport as transport  # noqa: E402
from test_annotation_autoload import AnnotationSession, binding_of, gradient  # noqa: E402
from test_prompt_policy import call_server, provider, provider_config, tool_map  # noqa: E402


def png_bytes(size: tuple[int, int] = (64, 64), color: tuple[int, int, int] = (40, 80, 120)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


def make_mask(path: Path, size: tuple[int, int] = (64, 64), *, box: tuple[int, int, int, int] | None = (8, 8, 32, 32), mode: str = "L") -> Path:
    if mode == "RGBA":
        image = Image.new("RGBA", size, (0, 0, 0, 255))
        if box is not None:
            for y in range(box[1], box[3]):
                for x in range(box[0], box[2]):
                    image.putpixel((x, y), (200, 200, 200, 255))
    else:
        image = Image.new("L", size, 0)
        if box is not None:
            for y in range(box[1], box[3]):
                for x in range(box[0], box[2]):
                    image.putpixel((x, y), 255)
    image.save(path, format="PNG")
    return path


def nb3_args(command: str, out_dir: Path, *extra: str, base_url: str = "https://generativelanguage.googleapis.com/v1beta", model: str = "gemini-nano-banana-3") -> object:
    return transport.build_parser().parse_args(
        [
            command,
            "--prompt",
            "test prompt",
            "--base-url",
            base_url,
            "--model",
            model,
            "--output-dir",
            str(out_dir),
            *extra,
        ]
    )


class NanoBanana3CapabilitiesTests(unittest.TestCase):
    def test_capabilities_and_aliases(self) -> None:
        for alias in ("gemini-nano-banana-3", "nano-banana-3"):
            for contract in ("gemini-generate-content", "openai-images"):
                cap = banana_models.resolve_model(contract, alias)
                self.assertEqual(cap["canonical_model"], "nano-banana-3")
                self.assertEqual(cap["wire_model"], alias)
                self.assertEqual(cap["resolutions"], ("1K", "2K", "4K", "8K"))
                self.assertIn("1:8", cap["aspect_ratios"])
                self.assertIn("8:1", cap["aspect_ratios"])
                self.assertEqual(cap["thinking_levels"], ("minimal", "medium", "high"))
                self.assertEqual(cap["default_thinking_level"], "medium")
                self.assertEqual(cap["resolution_sizing"], "area")
                self.assertTrue(cap["supports_background"])
                self.assertTrue(cap["supports_hard_mask"])
                self.assertTrue(cap["supports_output_mime_type"])
                self.assertEqual(cap["output_formats"], ("png", "jpeg"))
                self.assertEqual(cap["google_search_types"], ("web", "image"))
                with self.assertRaisesRegex(ValueError, "512px"):
                    banana_models.validate_resolution(contract, alias, "512px")

    def test_pixel_area_resolution_mapping_for_nb3(self) -> None:
        # 1408x11264 is official 4K for 1:8 (long edge > 8192, sqrt(area) ~= 3982 -> 4K, not 8K)
        self.assertEqual(
            banana_models.resolution_from_dimensions("gemini-generate-content", "gemini-nano-banana-3", 1408, 11264),
            "4K",
        )
        # 10880x6120 is official 8K for 16:9 (sqrt(area) ~= 8160 -> 8K)
        self.assertEqual(
            banana_models.resolution_from_dimensions("gemini-generate-content", "gemini-nano-banana-3", 10880, 6120),
            "8K",
        )
        self.assertEqual(
            banana_models.resolution_from_dimensions("gemini-generate-content", "gemini-nano-banana-3", 2048, 2048),
            "2K",
        )
        self.assertEqual(
            banana_models.resolution_from_dimensions("gemini-generate-content", "gemini-nano-banana-3", 1024, 1024),
            "1K",
        )
        # Legacy NB 2.1 keeps edge-based mapping capped at 4K
        self.assertEqual(
            banana_models.resolution_from_dimensions("gemini-generate-content", "gemini-nano-banana-2.1", 10880, 6120),
            "4K",
        )


class NanoBanana3GeminiTransportTests(unittest.TestCase):
    def test_thought_image_parts_are_filtered_out(self) -> None:
        thought_bytes = png_bytes((16, 16), (255, 0, 0))
        final_bytes = png_bytes((32, 32), (0, 255, 0))
        response = {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {"thought": True, "inlineData": {"mimeType": "image/png", "data": base64.b64encode(thought_bytes).decode("ascii")}},
                            {"text": "final"},
                            {"inlineData": {"mimeType": "image/png", "data": base64.b64encode(final_bytes).decode("ascii")}},
                        ]
                    }
                }
            ]
        }
        normalized = transport.data_response_from_candidates(response)
        self.assertEqual(len(normalized["data"]), 1)
        self.assertEqual(base64.b64decode(normalized["data"][0]["b64_json"]), final_bytes)

    def test_markdown_data_uri_in_text_part_is_accepted_as_fallback(self) -> None:
        image_bytes = png_bytes((24, 24), (0, 0, 255))
        encoded = base64.b64encode(image_bytes).decode("ascii")
        response = {"candidates": [{"content": {"role": "model", "parts": [
            {"text": f"Here you go\n![image](data:image/png;base64,{encoded})"},
        ]}}]}
        normalized = transport.data_response_from_candidates(response)
        self.assertEqual(len(normalized["data"]), 1)
        self.assertEqual(normalized["data"][0]["mimeType"], "image/png")
        self.assertEqual(base64.b64decode(normalized["data"][0]["b64_json"]), image_bytes)
        # Real inlineData always wins over text data URIs.
        inline = png_bytes((8, 8), (1, 2, 3))
        response["candidates"][0]["content"]["parts"].append(
            {"inlineData": {"mimeType": "image/png", "data": base64.b64encode(inline).decode("ascii")}})
        normalized = transport.data_response_from_candidates(response)
        self.assertEqual([base64.b64decode(item["b64_json"]) for item in normalized["data"]], [inline])
        with self.assertRaises(RuntimeError):
            transport.data_response_from_candidates({"candidates": [{"content": {"parts": [{"text": "no image"}]}}]})

    def test_vertex_ai_base_urls_build_publisher_model_endpoints(self) -> None:
        build = transport.generate_content_endpoint
        model = "gemini-nano-banana-3"
        suffix = f"publishers/google/models/{model}:generateContent"
        self.assertEqual(build("https://aiplatform.googleapis.com", model),
                         f"https://aiplatform.googleapis.com/v1beta1/{suffix}")
        self.assertEqual(build("https://aiplatform.googleapis.com/v1", model),
                         f"https://aiplatform.googleapis.com/v1/{suffix}")
        project = "https://us-central1-aiplatform.googleapis.com/v1/projects/p1/locations/us-central1"
        self.assertEqual(build(project, model), f"{project}/{suffix}")
        self.assertEqual(build(project + "/publishers/google/models/", model), f"{project}/{suffix}")
        self.assertEqual(build("https://aiplatform.googleapis.com", model, stream=True),
                         f"https://aiplatform.googleapis.com/v1beta1/publishers/google/models/{model}:streamGenerateContent?alt=sse")
        # Gemini API and relays keep the /v1beta/models layout.
        self.assertEqual(build("https://generativelanguage.googleapis.com", model),
                         f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent")
        self.assertEqual(build("https://relay.example/v1beta", model),
                         f"https://relay.example/v1beta/models/{model}:generateContent")

    def test_v1beta_and_image_config_required_for_8k_background_and_mask(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            out_dir = Path(directory) / "out"
            base = Path(directory) / "base.png"
            mask = make_mask(Path(directory) / "mask.png")
            base.write_bytes(png_bytes())

            # 8K rejected on /v1 and on response-format
            for bad_args in (
                nb3_args("generate", out_dir, "--resolution", "8K", base_url="https://generativelanguage.googleapis.com/v1"),
                nb3_args("generate", out_dir, "--resolution", "8K", "--generation-config-format", "response-format"),
            ):
                aspect, resolution, _, _ = transport.resolve_shape(bad_args, [])
                with self.assertRaisesRegex(ValueError, "8K resolution"):
                    transport.build_payload(bad_args, "test", [], aspect, resolution)

            # background rejected on /v1 and on response-format for NB3
            for bad_args in (
                nb3_args("generate", out_dir, "--background", "transparent", base_url="https://generativelanguage.googleapis.com/v1"),
                nb3_args("generate", out_dir, "--background", "transparent", "--generation-config-format", "response-format"),
            ):
                with self.assertRaisesRegex(ValueError, "imageConfig.background"):
                    transport.validate_common(bad_args)

            # mask rejected on /v1 and on response-format
            for bad_args in (
                nb3_args("edit", out_dir, "--image", str(base), "--mask", str(mask), base_url="https://generativelanguage.googleapis.com/v1"),
                nb3_args("edit", out_dir, "--image", str(base), "--mask", str(mask), "--generation-config-format", "response-format"),
            ):
                with self.assertRaisesRegex(ValueError, "Hard mask editing"):
                    transport.validate_common(bad_args)

    def test_background_and_google_search_payload_serialization(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            out_dir = Path(directory) / "out"
            args = nb3_args("generate", out_dir, "--background", "transparent", "--resolution", "8K", "--google-search")
            aspect, resolution, _, _ = transport.resolve_shape(args, [])
            payload = transport.build_payload(args, "cutout icon", [], aspect, resolution)
            self.assertEqual(payload["generationConfig"]["imageConfig"]["imageSize"], "8K")
            self.assertEqual(payload["generationConfig"]["imageConfig"]["background"], "TRANSPARENT")
            self.assertEqual(
                payload["tools"],
                [{"googleSearch": {"searchTypes": {"webSearch": {}, "imageSearch": {}}}}],
            )

            # Pro only emits web googleSearch (no searchTypes) and ignores background
            pro_args = nb3_args(
                "generate",
                out_dir,
                "--background",
                "transparent",
                "--google-search",
                model="nano-banana-pro",
            )
            aspect_p, res_p, _, _ = transport.resolve_shape(pro_args, [])
            pro_payload = transport.build_payload(pro_args, "weather chart", [], aspect_p, res_p)
            self.assertNotIn("background", pro_payload["generationConfig"]["imageConfig"])
            self.assertEqual(pro_payload["tools"], [{"googleSearch": {}}])

    def test_hard_mask_payload_binarization_exif_and_2k_budget(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            out_dir = Path(directory) / "out"
            base = Path(directory) / "base.png"
            mask = make_mask(Path(directory) / "mask.png", (64, 64), mode="RGBA")
            base.write_bytes(png_bytes((64, 64)))

            args = nb3_args("edit", out_dir, "--image", str(base), "--mask", str(mask))
            notes: list[str] = []
            aspect, resolution, _, _ = transport.resolve_shape(args, [str(base)])
            payload = transport.build_payload(args, "replace mug", [str(base)], aspect, resolution, notes)
            parts = payload["contents"][0]["parts"]
            self.assertEqual(parts[0]["imageMetadata"], {"referenceType": "BASE_IMAGE"})
            self.assertEqual(parts[1]["imageMetadata"], {"referenceType": "MASK"})
            self.assertEqual(parts[2], {"text": "replace mug"})

            # Encoded mask is strictly binary (only 0 and 255)
            decoded_mask = Image.open(BytesIO(base64.b64decode(parts[1]["inlineData"]["data"])))
            self.assertEqual(decoded_mask.mode, "L")
            mask_values = set(decoded_mask.tobytes())
            self.assertTrue(mask_values.issubset({0, 255}))
            self.assertIn(255, mask_values)

            # EXIF-rotated JPEG (raw 80x40 with Orientation=6 -> oriented 40x80) matches 40x80 mask
            exif_jpg = Path(directory) / "rotated.jpg"
            raw_img = Image.new("RGB", (80, 40), (30, 90, 150))
            exif = raw_img.getexif()
            exif[274] = 6
            raw_img.save(exif_jpg, format="JPEG", exif=exif)
            mask_oriented = make_mask(Path(directory) / "mask_oriented.png", (40, 80), box=(10, 10, 30, 40))
            exif_args = nb3_args("edit", out_dir, "--image", str(exif_jpg), "--mask", str(mask_oriented))
            exif_notes: list[str] = []
            aspect_e, res_e, _, _ = transport.resolve_shape(exif_args, [str(exif_jpg)])
            exif_payload = transport.build_payload(exif_args, "edit rotated", [str(exif_jpg)], aspect_e, res_e, exif_notes)
            self.assertIn("hard_mask_base_exif_transposed", exif_notes)
            transposed_base = Image.open(BytesIO(base64.b64decode(exif_payload["contents"][0]["parts"][0]["inlineData"]["data"])))
            self.assertEqual(transposed_base.size, (40, 80))

            # Oversized (> 4096 32x32 patches -> > 2048x2048) base + mask downscaled together
            big_base = Path(directory) / "big.png"
            big_mask = Path(directory) / "big_mask.png"
            Image.new("RGB", (2400, 2400), (60, 60, 60)).save(big_base, format="PNG")
            make_mask(big_mask, (2400, 2400), box=(400, 400, 1200, 1200))
            big_args = nb3_args("edit", out_dir, "--image", str(big_base), "--mask", str(big_mask))
            big_notes: list[str] = []
            aspect_b, res_b, _, _ = transport.resolve_shape(big_args, [str(big_base)])
            big_payload = transport.build_payload(big_args, "edit big", [str(big_base)], aspect_b, res_b, big_notes)
            self.assertIn("hard_mask_base_downscaled_to_2k_budget", big_notes)
            scaled_base = Image.open(BytesIO(base64.b64decode(big_payload["contents"][0]["parts"][0]["inlineData"]["data"])))
            scaled_mask = Image.open(BytesIO(base64.b64decode(big_payload["contents"][0]["parts"][1]["inlineData"]["data"])))
            self.assertEqual(scaled_base.size, scaled_mask.size)
            self.assertLessEqual(transport._patch_count(*scaled_base.size), transport.HARD_MASK_MAX_PATCHES)

            # All-black mask rejected
            empty_mask = make_mask(Path(directory) / "empty.png", (64, 64), box=None)
            empty_args = nb3_args("edit", out_dir, "--image", str(base), "--mask", str(empty_mask))
            with self.assertRaisesRegex(ValueError, "at least one white pixel"):
                transport.build_payload(empty_args, "x", [str(base)], "1:1", "2K")

            # JPEG mask rejected
            jpg_mask = Path(directory) / "mask.jpg"
            Image.new("L", (64, 64), 255).save(jpg_mask, format="JPEG")
            jpg_args = nb3_args("edit", out_dir, "--image", str(base), "--mask", str(jpg_mask))
            with self.assertRaisesRegex(ValueError, "lossless PNG"):
                transport.build_payload(jpg_args, "x", [str(base)], "1:1", "2K")

    def test_output_mime_type_defaults_to_png_and_validates_formats(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            out_dir = Path(directory) / "out"

            # Default NB3 on /v1beta explicitly requests lossless IMAGE_PNG alongside imageConfig
            default_args = nb3_args("generate", out_dir, "--resolution", "2K")
            notes: list[str] = []
            aspect, resolution, _, _ = transport.resolve_shape(default_args, [])
            payload = transport.build_payload(default_args, "opaque apple", [], aspect, resolution, notes)
            self.assertEqual(payload["generationConfig"]["responseFormat"], {"image": {"mimeType": "IMAGE_PNG"}})
            self.assertEqual(payload["generationConfig"]["imageConfig"], {"aspectRatio": "1:1", "imageSize": "2K"})
            self.assertIn("output_mime_type_png", notes)

            # Explicit JPEG sends IMAGE_JPEG
            jpeg_args = nb3_args("generate", out_dir, "--output-format", "jpeg")
            jpeg_notes: list[str] = []
            jpeg_payload = transport.build_payload(jpeg_args, "opaque apple", [], "1:1", "2K", jpeg_notes)
            self.assertEqual(jpeg_payload["generationConfig"]["responseFormat"], {"image": {"mimeType": "IMAGE_JPEG"}})
            self.assertIn("output_mime_type_jpeg", jpeg_notes)

            # response-format mode on /v1beta merges mimeType into responseFormat.image
            rf_args = nb3_args("generate", out_dir, "--generation-config-format", "response-format")
            rf_payload = transport.build_payload(rf_args, "opaque apple", [], "1:1", "2K")
            self.assertEqual(
                rf_payload["generationConfig"],
                {"responseFormat": {"image": {"aspectRatio": "1:1", "imageSize": "2K", "mimeType": "IMAGE_PNG"}}},
            )

            # Explicit /v1 omits IMAGE_PNG cleanly instead of failing basic 1K/2K/4K NB3 requests
            v1_args = nb3_args("generate", out_dir, base_url="https://generativelanguage.googleapis.com/v1")
            v1_notes: list[str] = []
            v1_payload = transport.build_payload(v1_args, "opaque apple", [], "1:1", "2K", v1_notes)
            self.assertNotIn("responseFormat", v1_payload["generationConfig"])
            self.assertIn("output_format_png_requires_v1beta_omitted", v1_notes)

            # WebP and transparent+JPEG are rejected
            with self.assertRaisesRegex(ValueError, "supports only PNG and JPEG"):
                transport.validate_common(nb3_args("generate", out_dir, "--output-format", "webp"))
            with self.assertRaisesRegex(ValueError, "transparent backgrounds require PNG"):
                transport.validate_common(
                    nb3_args("generate", out_dir, "--background", "transparent", "--output-format", "jpeg")
                )

            # Pro / 2 / 2.1 do NOT inject responseFormat.image.mimeType
            for legacy_model in ("nano-banana-pro", "gemini-3.1-flash-image", "gemini-nano-banana-2.1"):
                legacy_args = nb3_args("generate", out_dir, model=legacy_model)
                legacy_payload = transport.build_payload(legacy_args, "legacy", [], "1:1", "2K")
                self.assertNotIn("responseFormat", legacy_payload["generationConfig"])

    def test_output_format_mismatch_warning_without_fake_reencoding(self) -> None:
        jpg_buf = BytesIO()
        Image.new("RGB", (64, 64), (180, 40, 40)).save(jpg_buf, format="JPEG")
        jpg_bytes = jpg_buf.getvalue()
        png_data = png_bytes((64, 64))

        with tempfile.TemporaryDirectory() as directory:
            out_dir = Path(directory) / "out_jpg"
            args = nb3_args("generate", out_dir)
            fake_jpg_response = {
                "candidates": [{
                    "content": {
                        "parts": [{
                            "inlineData": {
                                "mimeType": "image/jpeg",
                                "data": base64.b64encode(jpg_bytes).decode("ascii"),
                            }
                        }]
                    }
                }]
            }
            with mock.patch.object(transport, "api_key", return_value="dummy-key"), \
                 mock.patch.object(transport, "json_request", return_value=fake_jpg_response):
                result = transport.run_request(args, [])

            saved = Path(result["images"][0])
            self.assertEqual(saved.suffix, ".jpg")
            self.assertEqual(saved.read_bytes(), jpg_bytes)
            self.assertTrue(
                any("responseFormat.image.mimeType=IMAGE_PNG" in w and "JPEG" in w for w in result["warnings"]),
                result["warnings"],
            )

            out_png_dir = Path(directory) / "out_png"
            args_png = nb3_args("generate", out_png_dir)
            fake_png_response = {
                "candidates": [{
                    "content": {
                        "parts": [{
                            "inlineData": {
                                "mimeType": "image/png",
                                "data": base64.b64encode(png_data).decode("ascii"),
                            }
                        }]
                    }
                }]
            }
            with mock.patch.object(transport, "api_key", return_value="dummy-key"), \
                 mock.patch.object(transport, "json_request", return_value=fake_png_response):
                ok_result = transport.run_request(args_png, [])

            self.assertEqual(Path(ok_result["images"][0]).suffix, ".png")
            self.assertEqual(ok_result["warnings"], [])


class NanoBanana3McpIntegrationTests(unittest.TestCase):
    @staticmethod
    def nb_config(
        model: str = "gemini-nano-banana-3",
        transport_name: str = "gemini-generate-content",
        *,
        base_url: str = "https://generativelanguage.googleapis.com/v1beta",
        google_search: bool = False,
    ) -> dict[str, object]:
        cfg = provider_config(["nb"], {"nb": {**provider(model, transport_name), "base_url": base_url}})
        cfg["google_search"] = google_search
        return cfg

    def test_8k_policy_visual_vs_explicit_and_semantic_cap(self) -> None:
        cfg = self.nb_config()
        # Visual wording "8K超高分辨率" alone does not trigger the 8K tier.
        visual = call_server(cfg, "tools/call", {
            "name": "generate_image",
            "arguments": {
                "prompt": "一张具备8K超高分辨率画质的静物摄影",
                "dry_run": True,
            },
        })
        self.assertFalse(visual["result"].get("isError"), json.dumps(visual))
        self.assertEqual(visual["result"]["structuredContent"]["requested_resolution"], "2K")

        # An explicit 8K tier survives visual-quality wording in the expanded prompt.
        visual_explicit = call_server(cfg, "tools/call", {
            "name": "generate_image",
            "arguments": {
                "prompt": "一张具备8K超高分辨率画质的静物摄影",
                "resolution": "8k",
                "resolution_user_requested": True,
                "dry_run": True,
            },
        })
        self.assertFalse(visual_explicit["result"].get("isError"), json.dumps(visual_explicit))
        self.assertEqual(visual_explicit["result"]["structuredContent"]["requested_resolution"], "8K")
        self.assertEqual(
            visual_explicit["result"]["structuredContent"]["request"]["generation_config"]["imageConfig"]["imageSize"],
            "8K",
        )

        # Semantic "超高清" still caps at 4K, never 8K
        semantic = call_server(cfg, "tools/call", {
            "name": "generate_image",
            "arguments": {"prompt": "一张超高清精细建筑摄影", "dry_run": True},
        })
        self.assertEqual(semantic["result"]["structuredContent"]["requested_resolution"], "4K")

        # Explicit 8K delivery request sends 8K
        explicit = call_server(cfg, "tools/call", {
            "name": "generate_image",
            "arguments": {
                "prompt": "a crisp architectural photograph, output resolution 8K",
                "resolution": "8k",
                "resolution_user_requested": True,
                "dry_run": True,
            },
        })
        self.assertEqual(explicit["result"]["structuredContent"]["requested_resolution"], "8K")
        self.assertEqual(
            explicit["result"]["structuredContent"]["request"]["generation_config"]["imageConfig"]["imageSize"],
            "8K",
        )

    def test_background_policy_for_nb3_and_older_banana_models(self) -> None:
        # NB3 sends imageConfig.background and maps transparent+jpeg -> png with warning
        resp = call_server(self.nb_config(), "tools/call", {
            "name": "generate_image",
            "arguments": {
                "prompt": "isolated porcelain vase cutout",
                "background": "transparent",
                "output_format": "jpeg",
                "output_format_user_requested": True,
                "dry_run": True,
            },
        })
        self.assertFalse(resp["result"].get("isError"), json.dumps(resp))
        content = resp["result"]["structuredContent"]
        self.assertEqual(content["request"]["generation_config"]["imageConfig"]["background"], "TRANSPARENT")
        self.assertIn('Mapped output_format="jpeg" to "png"', " ".join(content.get("warnings", [])))

        # NB3 on openai-images also allows transparent and maps jpeg -> png
        oai_resp = call_server(
            self.nb_config("gemini-nano-banana-3", "openai-images", base_url="https://example.invalid/v1"),
            "tools/call",
            {
                "name": "generate_image",
                "arguments": {
                    "prompt": "isolated ceramic mug",
                    "background": "transparent",
                    "output_format": "jpeg",
                    "output_format_user_requested": True,
                    "dry_run": True,
                },
            },
        )
        self.assertFalse(oai_resp["result"].get("isError"), json.dumps(oai_resp))
        self.assertEqual(oai_resp["result"]["structuredContent"]["request"]["background"], "transparent")
        self.assertEqual(oai_resp["result"]["structuredContent"]["request"]["output_format"], "png")

        # Older Nano Banana models silently omit background without erroring
        for legacy in ("nano-banana-pro", "gemini-3.1-flash-image", "gemini-nano-banana-2.1"):
            legacy_resp = call_server(self.nb_config(legacy), "tools/call", {
                "name": "generate_image",
                "arguments": {"prompt": "sticker icon", "background": "transparent", "dry_run": True},
            })
            self.assertFalse(legacy_resp["result"].get("isError"), json.dumps(legacy_resp))
            self.assertNotIn(
                "background",
                legacy_resp["result"]["structuredContent"]["request"]["generation_config"]["imageConfig"],
            )

    def test_global_google_search_switch_and_status(self) -> None:
        # Off by default
        off_status = call_server(self.nb_config(google_search=False), "tools/call", {"name": "get_provider_status", "arguments": {}})
        self.assertEqual(off_status["result"]["structuredContent"]["google_search"], {"setting": False, "applied": False})

        # On for NB3 -> web + image search
        on_cfg = self.nb_config(google_search=True)
        on_status = call_server(on_cfg, "tools/call", {"name": "get_provider_status", "arguments": {}})
        self.assertEqual(on_status["result"]["structuredContent"]["google_search"], {"setting": True, "applied": True})
        self.assertIn("Google Search: true (applied: enabled)", on_status["result"]["content"][0]["text"])

        gen = call_server(on_cfg, "tools/call", {
            "name": "generate_image",
            "arguments": {"prompt": "current weather infographic", "dry_run": True},
        })
        self.assertEqual(
            gen["result"]["structuredContent"]["request"]["tools"],
            [{"googleSearch": {"searchTypes": {"webSearch": {}, "imageSearch": {}}}}],
        )

        # On for openai-images -> not applied
        oai_status = call_server(
            self.nb_config("gemini-nano-banana-3", "openai-images", base_url="https://example.invalid/v1", google_search=True),
            "tools/call",
            {"name": "get_provider_status", "arguments": {}},
        )
        self.assertEqual(oai_status["result"]["structuredContent"]["google_search"], {"setting": True, "applied": False})

    def test_edit_image_mask_tool_contract_and_sidebar_autoload(self) -> None:
        tools = tool_map(call_server(self.nb_config(), "tools/list", {}))
        self.assertIn("mask", tools["edit_image"]["inputSchema"]["properties"])
        self.assertNotIn("mask", tools["generate_image"]["inputSchema"]["properties"])
        self.assertNotIn("mask", tools["edit_image_batch"]["inputSchema"]["properties"])

        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory) / "photo.png"
            mask = make_mask(Path(directory) / "mask.png")
            base.write_bytes(png_bytes())

            ok = call_server(self.nb_config(), "tools/call", {
                "name": "edit_image",
                "arguments": {"prompt": "swap mug", "images": [str(base)], "mask": str(mask), "dry_run": True},
            })
            self.assertFalse(ok["result"].get("isError"), json.dumps(ok))
            self.assertEqual(Path(ok["result"]["structuredContent"]["mask"]).resolve(), mask.resolve())

            # Non-NB3 model rejected before transport
            bad_model = call_server(self.nb_config("gemini-nano-banana-2.1"), "tools/call", {
                "name": "edit_image",
                "arguments": {"prompt": "swap mug", "images": [str(base)], "mask": str(mask), "dry_run": True},
            })
            self.assertTrue(bad_model.get("result", {}).get("isError") or isinstance(bad_model.get("error"), dict))
            self.assertIn("Nano Banana 3", json.dumps(bad_model))

            # Batch edit rejects mask
            bad_batch = call_server(self.nb_config(), "tools/call", {
                "name": "edit_image_batch",
                "arguments": {
                    "jobs": [{"prompt": "swap mug", "images": [str(base)]}],
                    "mask": str(mask),
                    "dry_run": True,
                },
            })
            self.assertTrue(bad_batch.get("result", {}).get("isError") or isinstance(bad_batch.get("error"), dict))
            self.assertIn("only by edit_image", json.dumps(bad_batch))

            # Sidebar hard mask autoload for NB3 (base_url defaults to /v1beta on unversioned host, so avoid /v1)
            session = AnnotationSession("gemini-nano-banana-3", transport="gemini-generate-content")
            self.addCleanup(session.close)
            cfg_path = session.data_home / "providers.json"
            cfg_obj = json.loads(cfg_path.read_text(encoding="utf-8"))
            cfg_obj["providers"]["test"]["base_url"] = "https://generativelanguage.googleapis.com/v1beta"
            cfg_path.write_text(json.dumps(cfg_obj), encoding="utf-8")
            img = Path(directory) / "cat.png"
            gradient((64, 64)).save(img)
            layer = session.add_layer("mask", (64, 64), binding=binding_of(img))
            make_mask(layer, (64, 64), box=(8, 8, 32, 32))
            auto = session.call("tools/call", {
                "name": "edit_image",
                "arguments": {"prompt": "replace masked area with red scarf", "images": [str(img)], "dry_run": True},
            })
            self.assertNotIn("error", auto, json.dumps(auto))
            self.assertFalse(auto["result"].get("isError"), json.dumps(auto))
            sc = auto["result"]["structuredContent"]
            self.assertEqual(sc["annotation_applied"], "mask")
            self.assertEqual(Path(sc["mask"]).resolve(), layer.resolve())
            text = "\n".join(item.get("text", "") for item in auto["result"]["content"])
            self.assertIn("BASE_IMAGE + MASK", text)

            # Sidebar flatten autoload also works on gemini-generate-content
            flatten_session = AnnotationSession("gemini-nano-banana-3", transport="gemini-generate-content")
            self.addCleanup(flatten_session.close)
            flatten_layer = flatten_session.add_layer("flatten", (64, 64), binding=binding_of(img))
            flat = flatten_session.call("tools/call", {
                "name": "edit_image",
                "arguments": {"prompt": "follow drawn notes", "images": [str(img)], "dry_run": True},
            })
            self.assertNotIn("error", flat, json.dumps(flat))
            self.assertEqual(flat["result"]["structuredContent"]["annotation_applied"], "flatten")
            self.assertEqual(Path(flat["result"]["structuredContent"]["flatten_markup"]).resolve(), flatten_layer.resolve())

            # Waiting mask rejected cleanly on gpt-image-2.6
            gpt_session = AnnotationSession("gpt-image-2.6", transport="openai-images")
            self.addCleanup(gpt_session.close)
            gpt_layer = gpt_session.add_layer("mask", (64, 64), binding=binding_of(img))
            make_mask(gpt_layer, (64, 64), box=(8, 8, 32, 32))
            rejected = gpt_session.call("tools/call", {
                "name": "edit_image",
                "arguments": {"prompt": "replace masked area", "images": [str(img)], "dry_run": True},
            })
            self.assertTrue(rejected.get("result", {}).get("isError") or "error" in rejected)
            self.assertIn("hard mask", json.dumps(rejected))

    def test_mcp_output_format_policy_for_nb3(self) -> None:
        cfg = self.nb_config()
        # Default request (omitted output_format) explicitly requests lossless IMAGE_PNG
        default_res = call_server(cfg, "tools/call", {
            "name": "generate_image",
            "arguments": {"prompt": "studio apple", "dry_run": True, "verbose": True},
        })
        self.assertFalse(default_res["result"].get("isError"), json.dumps(default_res))
        self.assertEqual(
            default_res["result"]["structuredContent"]["request"]["generation_config"]["responseFormat"],
            {"image": {"mimeType": "IMAGE_PNG"}},
        )

        # Explicit JPEG sends IMAGE_JPEG
        jpeg_res = call_server(cfg, "tools/call", {
            "name": "generate_image",
            "arguments": {
                "prompt": "studio apple",
                "output_format": "jpeg",
                "output_format_user_requested": True,
                "dry_run": True,
                "verbose": True,
            },
        })
        self.assertFalse(jpeg_res["result"].get("isError"), json.dumps(jpeg_res))
        self.assertEqual(
            jpeg_res["result"]["structuredContent"]["request"]["generation_config"]["responseFormat"],
            {"image": {"mimeType": "IMAGE_JPEG"}},
        )

        # Explicit WebP is rejected on NB3 gemini-generate-content
        webp_res = call_server(cfg, "tools/call", {
            "name": "generate_image",
            "arguments": {
                "prompt": "studio apple",
                "output_format": "webp",
                "output_format_user_requested": True,
                "dry_run": True,
            },
        })
        self.assertTrue(webp_res.get("result", {}).get("isError") or isinstance(webp_res.get("error"), dict))
        self.assertIn("PNG and JPEG", json.dumps(webp_res))

        # Unrequested WebP is normalized back to PNG by delivery policy
        unreq_webp = call_server(cfg, "tools/call", {
            "name": "generate_image",
            "arguments": {
                "prompt": "studio apple",
                "output_format": "webp",
                "dry_run": True,
                "verbose": True,
            },
        })
        self.assertFalse(unreq_webp["result"].get("isError"), json.dumps(unreq_webp))
        self.assertEqual(
            unreq_webp["result"]["structuredContent"]["request"]["generation_config"]["responseFormat"],
            {"image": {"mimeType": "IMAGE_PNG"}},
        )

        # NB 2.1 does not inject responseFormat
        nb21 = call_server(self.nb_config("gemini-nano-banana-2.1"), "tools/call", {
            "name": "generate_image",
            "arguments": {"prompt": "studio apple", "dry_run": True, "verbose": True},
        })
        self.assertFalse(nb21["result"].get("isError"), json.dumps(nb21))
        self.assertNotIn("responseFormat", nb21["result"]["structuredContent"]["request"]["generation_config"])


if __name__ == "__main__":
    unittest.main()
