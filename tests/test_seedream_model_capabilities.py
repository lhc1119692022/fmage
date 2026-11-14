from __future__ import annotations

from copy import deepcopy
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import seedream_models as models
import seedream_transport as transport


class SeedreamIdentityTests(unittest.TestCase):
    def test_exact_versions_and_platform_decorations(self):
        for identity in ("doubao", "seedream", "doubao-seedream"):
            for version in ("5.0", "5-0", "5_0"):
                for wire in (f"{identity}-{version}-pro", f"Relay/{identity}-{version}-PRO:official"):
                    with self.subTest(wire=wire):
                        self.assertEqual(models.model_family(wire), "seedream-5.0-pro")
            for version in ("5.5", "5-5", "5_5"):
                with self.subTest(identity=identity, version=version):
                    self.assertEqual(models.model_family(f"APIMart/{identity}-{version}:official"), "seedream-5.5")

    def test_identity_and_pro_are_tokens_not_substrings_or_defaults(self):
        for wire in ("notseedream-5.0-pro", "seedreamish-5.0-pro", "doubaox-5.0-pro", "seedream5.0-pro",
                     "seedream-5.0-professional", "seedream-5.0-ipro", "seedream-5.0-pro2", "seedream-5.0",
                     "doubao-5-0", "5.0-pro", "seedream", "", "   ", None, 55):
            with self.subTest(wire=wire), self.assertRaises(ValueError):
                models.model_family(wire)

    def test_unsupported_or_ambiguous_versions_cannot_be_overridden(self):
        for wire in ("seedream-5.50", "seedream-5-50", "seedream-5_50", "seedream-05.0-pro", "seedream-5.00-pro",
                     "seedream-4.5", "seedream-6.0-pro", "seedream-5.0.1-pro", "seedream-5_0_1-pro",
                     "seedream-5-0-1-pro", "seedream-5.0-1-pro", "seedream-5_0-1-pro", "seedream-5.5-1",
                     "seedream-5.0-pro/5.5", "seedream-5-0-pro+5-5", "seedream-5.5+6.0"):
            for explicit in (None, "seedream-5.0-pro", "seedream-5.5"):
                with self.subTest(wire=wire, explicit=explicit), self.assertRaises(ValueError):
                    models.model_family(wire, explicit)

    def test_unsupported_and_conflicting_tiers_cannot_be_overridden(self):
        for tier in ("lite", "flash", "preview"):
            for version in ("5.0", "5-0", "5_0"):
                for suffix in (tier, f"pro+{tier}", f"{tier}/pro", f"pro-{tier.upper()}"):
                    for explicit in (None, "seedream-5.0-pro", "seedream-5.5"):
                        with self.subTest(tier=tier, version=version, suffix=suffix, explicit=explicit), self.assertRaises(ValueError):
                            models.model_family(f"seedream-{version}-{suffix}", explicit)
        for tier in ("pro", "lite", "flash", "preview"):
            with self.subTest(tier=tier), self.assertRaises(ValueError):
                models.model_family(f"seedream-5.5-{tier}", "seedream-5.5")

    def test_known_260128_lite_ids_never_become_pro(self):
        for identifier in models.SPEC["classification"]["known_lite_ids"]:
            for wire in (identifier, f"relay/{identifier}:pro", f"PRO/{identifier}"):
                for explicit in (None, "seedream-5.0-pro", "seedream-5.5"):
                    with self.subTest(wire=wire, explicit=explicit), self.assertRaises(ValueError):
                        models.model_family(wire, explicit)

    def test_opaque_endpoint_requires_explicit_noncontradictory_family(self):
        for wire in ("ep-20261110-abcdefgh", "private-image-endpoint", "relay/custom-model"):
            with self.subTest(wire=wire), self.assertRaises(ValueError):
                models.model_family(wire)
            for family in ("seedream-5.0-pro", "seedream-5.5"):
                with self.subTest(wire=wire, family=family):
                    self.assertEqual(models.model_family(wire, family), family)
        for wire, family in (("seedream-5.5", "seedream-5.0-pro"), ("seedream-5.0-pro", "seedream-5.5")):
            with self.subTest(wire=wire, family=family), self.assertRaises(ValueError):
                models.model_family(wire, family)
        for family in ("seedream-5.0", "seedream-5.5-pro", "", "auto"):
            with self.subTest(family=family), self.assertRaises(ValueError):
                models.model_family("ep-opaque", family)

    def test_capabilities_and_transport_scope(self):
        self.assertEqual(set(models.SPEC["models"]), {"seedream-5.0-pro", "seedream-5.5"})
        for name in models.TRANSPORTS:
            capability = models.model_capability("seedream-5.0-pro", transport=name)
            self.assertEqual(capability["resolutions"], ["1K", "1.5K", "2K"])
            self.assertEqual(capability["max_reference_images"], 10)
            self.assertEqual(capability["max_decomposition_images"], 17)
            self.assertFalse(capability["text_recognition"])
        capability = models.model_capability("seedream-5.5", transport="seedream-apimart")
        self.assertEqual(capability["max_decomposition_images"], 100)
        self.assertEqual(capability["default_decomposition_images"], 30)
        self.assertTrue(capability["text_recognition"])
        for name in ("seedream-ark", "seedream-seedrouter", "openai-images"):
            with self.subTest(transport=name), self.assertRaises(ValueError):
                models.model_capability("seedream-5.5", transport=name)


class SeedreamCanvasTests(unittest.TestCase):
    def test_default_and_downward_tier_mapping(self):
        for requested, expected in ((None, "2K"), ("1K", "1K"), ("1.5K", "1.5K"), ("2K", "2K"),
                                    ("4K", "2K"), ("1.7K", "1.5K"), ("1.4K", "1K"),
                                    ("2048px", "2K"), ("1536px", "1.5K"), ("1024px", "1K")):
            with self.subTest(requested=requested):
                canvas = models.resolve_canvas(resolution=requested)
                self.assertEqual(canvas["payload"], {"size": expected})
                self.assertEqual(canvas["requested_resolution"], expected)
                self.assertIsNone(canvas["reference_size"])
                if requested in ("4K", "1.7K", "1.4K"):
                    self.assertTrue(canvas["warnings"])
        for value in ("0.5K", "0.999K", "512px", "1023px", "0K", "-1K", "garbage"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                models.resolve_canvas(resolution=value)

    def test_exact_size_precedes_tier_and_aspect(self):
        for name in models.TRANSPORTS:
            with self.subTest(transport=name):
                canvas = models.resolve_canvas(size=" 1536 X 1024 ", aspect="1:1", resolution="4K", transport=name)
                self.assertEqual(canvas["payload"], {"size": "1536x1024"})
                self.assertEqual(canvas["requested_size"], "1536x1024")
                self.assertIsNone(canvas["requested_resolution"])
                self.assertIsNone(canvas["requested_aspect"])
                self.assertIsNone(canvas["reference_size"])
                self.assertTrue(canvas["warnings"])

    def test_exact_area_and_aspect_bounds_are_inclusive(self):
        for width, height in ((960, 960), (2101, 2200), (3840, 240), (240, 3840)):
            with self.subTest(width=width, height=height):
                pixels = f"{width}x{height}"
                self.assertEqual(models.validate_pixels(width, height), pixels)
                self.assertEqual(models.resolve_canvas(size=pixels)["payload"], {"size": pixels})
        for width, height in ((959, 960), (2101, 2201), (3841, 240), (240, 3841), (0, 1024), (-1024, 1024)):
            with self.subTest(width=width, height=height), self.assertRaises(ValueError):
                models.validate_pixels(width, height)

    def test_ratios_normalize_and_enforce_bounds(self):
        for value, expected in (("32:18", "16:9"), (" 6 / 4 ", "3:2"), ("16x9", "16:9"),
                                ("5:4", "5:4"), ("1:16", "1:16"), ("16:1", "16:1")):
            with self.subTest(value=value):
                self.assertEqual(models.aspect_ratio(value)[0], expected)
        for value in ("0:1", "1:0", "17:1", "1:17", "-1:1", "1.5:1", "portrait"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                models.aspect_ratio(value)
        with self.assertRaises(ValueError):
            models.resolve_canvas(size="16:9", aspect="1:1")
        self.assertEqual(models.resolve_canvas(size="16x9", aspect="32:18", transport="seedream-apimart")["payload"],
                         {"size": "16:9", "resolution": "2K"})

    def test_ark_and_router_require_prompt_ratio_without_exact_pixel_conversion(self):
        for name in ("seedream-ark", "seedream-seedrouter"):
            for prompt in ("Original composition 16:9.", "Original 32 x 18 composition.", "Original 16\uff1a9 composition."):
                with self.subTest(transport=name, prompt=prompt):
                    canvas = models.resolve_canvas(aspect="16:9", resolution="1.7K", transport=name, prompt=prompt)
                    self.assertEqual(canvas["payload"], {"size": "1.5K"})
                    self.assertEqual(canvas["requested_aspect"], "16:9")
                    self.assertEqual(canvas["reference_size"], "2048x1152")
            for prompt in ("Original prompt.", "Original portrait 9:16."):
                with self.subTest(transport=name, prompt=prompt), self.assertRaises(ValueError):
                    models.resolve_canvas(aspect="16:9", transport=name, prompt=prompt)

    def test_apimart_sends_ratio_and_tier_not_reference_pixels(self):
        for aspect in models.SPEC["apimart_aspect_ratios"]:
            with self.subTest(aspect=aspect):
                canvas = models.resolve_canvas(aspect=aspect, resolution="4K", transport="seedream-apimart", prompt="Unmodified prompt.")
                self.assertEqual(canvas["payload"], {"size": aspect, "resolution": "2K"})
                self.assertEqual(canvas["reference_size"], models.SPEC["size_table"]["2K"].get(aspect))
        with self.assertRaises(ValueError):
            models.resolve_canvas(aspect="5:4", transport="seedream-apimart")
        self.assertEqual(models.resolve_canvas(size="1280x1024", transport="seedream-apimart")["payload"], {"size": "1280x1024"})

    def test_decomposition_accepts_only_tiers_and_no_aspect_override(self):
        for name in models.TRANSPORTS:
            for size, expected in ((None, "2K"), ("1K", "1K"), ("1.5K", "1.5K"), ("4K", "2K"), ("auto", "auto")):
                with self.subTest(transport=name, size=size):
                    canvas = models.resolve_canvas(size=size, decompose=True, transport=name)
                    self.assertEqual(canvas["payload"], {"size": expected})
                    self.assertIsNone(canvas["reference_size"])
            for arguments in ({"size": "1024x1024"}, {"size": "16:9"}, {"aspect": "1:1"}):
                with self.subTest(transport=name, arguments=arguments), self.assertRaises(ValueError):
                    models.resolve_canvas(decompose=True, transport=name, **arguments)
        with self.assertRaises(ValueError):
            models.resolve_canvas(transport="openai-images")

    def test_reference_table_is_not_an_exact_output_promise(self):
        self.assertIn("not exact", models.SPEC["size_table_note"].lower())
        for name in models.TRANSPORTS:
            with self.subTest(transport=name):
                canvas = models.resolve_canvas(aspect="16:9", transport=name, prompt="Original composition 16:9.")
                self.assertEqual(canvas["reference_size"], "2816x1584")
                self.assertNotIn("2816x1584", canvas["payload"].values())


class SeedreamPayloadPreservationTests(unittest.TestCase):
    def test_wire_model_and_prompt_are_preserved_verbatim(self):
        for name in models.TRANSPORTS:
            for wire, family in (("Relay/DoUbAo-Seedream-5_0-PRO:official", None), ("ep-20261110-private", "seedream-5.0-pro")):
                prompt = "  Original composition 16:9.\nKeep every word and spacing.  "
                arguments = ["generate", "--transport", name, "--base-url", "https://example.invalid", "--model", wire,
                             "--prompt", prompt, "--aspect", "16:9", "--resolution", "4K", "--output-dir", ".", "--dry-run"]
                if family:
                    arguments.extend(["--model-family", family])
                args = transport.build_parser().parse_args(arguments)
                before = deepcopy(vars(args))
                with self.subTest(transport=name, wire=wire):
                    payload, canvas, capability = transport.build_payload(args)
                    self.assertEqual(payload["model"], wire)
                    self.assertEqual(payload["prompt"], prompt)
                    self.assertEqual(vars(args), before)
                    self.assertEqual(capability["canonical_model"], "seedream-5.0-pro")
                    self.assertEqual(payload["size"], "16:9" if name == "seedream-apimart" else "2K")
                    self.assertEqual(canvas["reference_size"], "2816x1584")


if __name__ == "__main__":
    unittest.main()
