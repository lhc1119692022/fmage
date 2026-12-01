from __future__ import annotations

from copy import deepcopy
from contextlib import redirect_stderr
import io
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import seedream_models as models
import seedream_transport as transport


class SeedreamIdentityTests(unittest.TestCase):
    def test_recognized_family_and_unsupported_names(self):
        for identity in ('doubao', 'seedream', 'doubao-seedream'):
            for version in ('5.0', '5-0', '5_0'):
                self.assertEqual(models.model_family(f'{identity}-{version}-pro'), 'seedream-5.0-pro')
            for version in ('5.5', '5-5', '5_5'):
                self.assertEqual(models.model_family(f'APIMart/{identity}-{version}:official'), 'seedream-5.5')
        for wire in ('seedream-5.50', 'seedream-5-50', 'seedream-5.0.1-pro', 'seedream-5-0-1-pro',
                     'seedream-5.5-pro', 'seedream-5.0-pro-lite', 'doubao-seedream-5-0-260128'):
            with self.subTest(wire=wire), self.assertRaises(ValueError):
                models.model_family(wire)

    def test_opaque_ids_do_not_guess_and_user_family_is_not_supported(self):
        for wire in ('ep-20261110-abcdefgh', 'private-image-endpoint', 'relay/custom-model'):
            self.assertIsNone(models.model_family(wire))
            self.assertIsNone(models.model_capability(wire)['canonical_model'])
            self.assertEqual(models.model_capability(wire)['max_reference_images'], 10)
        with self.assertRaises(TypeError):
            models.model_family('ep-opaque', 'seedream-5.5')
        with self.assertRaises(TypeError):
            models.model_capability('ep-opaque', transport='seedream-ark')
        stderr = io.StringIO()
        with self.assertRaises(SystemExit), redirect_stderr(stderr):
            transport.build_parser().parse_args(['generate', '--base-url', 'https://ark.invalid',
                '--model', 'ep-opaque', '--output-dir', '.', '--model-family', 'seedream-5.5'])
        self.assertIn('unrecognized arguments: --model-family', stderr.getvalue())

    def test_one_sync_contract_two_distinct_roots(self):
        self.assertEqual(set(models.TRANSPORTS), {'seedream-ark', 'seedream-compat'})
        self.assertEqual(models.api_root('seedream-ark'), '/api/v3')
        self.assertEqual(models.api_root('seedream-compat'), '/v1')
        for removed in ('seedream-apimart', 'seedream-seedrouter', 'openai-images'):
            with self.assertRaises(ValueError):
                models.api_root(removed)
        for family in ('seedream-5.0-pro', 'seedream-5.5'):
            self.assertEqual(models.model_capability(family)['canonical_model'], family)


class SeedreamCanvasTests(unittest.TestCase):
    def test_default_downward_tiers_and_exact_pixels(self):
        for requested, expected_tier, expected_size in (
            (None, '2K', '2048x2048'),
            ('1K', '1K', '1024x1024'),
            ('1.5K', '1.5K', '1536x1536'),
            ('4K', '2K', '2048x2048'),
            ('1.7K', '1.5K', '1536x1536'),
            ('2048px', '2K', '2048x2048'),
        ):
            with self.subTest(requested=requested):
                canvas = models.resolve_canvas(resolution=requested)
                self.assertEqual(canvas['payload'], {'size': expected_size})
                self.assertEqual(canvas['requested_resolution'], expected_tier)
        for value in ('0K', 'garbage'):
            with self.assertRaises(ValueError):
                models.resolve_canvas(resolution=value)
        below = models.resolve_canvas(resolution='512px')
        self.assertEqual(below['payload'], {'size': '1024x1024'})
        self.assertEqual(below['requested_resolution'], '1K')
        self.assertTrue(any('up to 1K' in item for item in below['warnings']))
        self.assertEqual(models.resolve_canvas(size='1920x1080', resolution='4K', aspect='1:1')['payload'], {'size': '1920x1080'})
        with self.assertRaises(ValueError):
            models.resolve_canvas(size='0x1920')

    def test_invalid_exact_sizes_reverse_map_to_official_table_or_range(self):
        cases = (
            # (size, model, expected, note fragment)
            ('512x512', 'doubao-seedream-5-0-pro-260128', '1024x1024', 'official 1K 1:1'),
            ('640x360', 'doubao-seedream-5-5-260128', '1424x800', 'official 1K 16:9'),
            ('4096x4096', 'doubao-seedream-5-0-pro-260128', '2048x2048', 'official 2K 1:1'),
            ('7680x3292', None, '3136x1344', 'official 2K 21:9'),
            ('4096x4096', 'doubao-seedream-5-5-260128', '2880x2880', 'same aspect ratio'),
            ('600x500', 'seedream-5.0-pro', None, 'same aspect ratio'),
            ('8000x100', None, None, 'same aspect ratio'),
        )
        for size, model, expected, fragment in cases:
            with self.subTest(size=size, model=model):
                canvas = models.resolve_canvas(size=size, model=model)
                mapped = canvas['payload']['size']
                if expected:
                    self.assertEqual(mapped, expected)
                width, height = map(int, mapped.split('x'))
                self.assertEqual(models.validate_pixels(width, height, model), mapped)
                self.assertTrue(any('reverse-mapped' in item and fragment in item for item in canvas['warnings']), canvas['warnings'])
        # 5.5 accepts up to 2880x2880 natively; 5.0 Pro and unrecognized IDs keep the 2K x 1.1025 cap.
        self.assertEqual(models.resolve_canvas(size='2880x2160', model='doubao-seedream-5-5-260128')['warnings'], [])
        self.assertEqual(models.resolve_canvas(size='2880x2160', model='seedream-5.0-pro')['payload']['size'], '2368x1776')
        self.assertEqual(models.resolve_canvas(size='2880x2160', model='ep-20261201-opaque')['payload']['size'], '2368x1776')
        # Legal sizes pass unchanged and decomposition still refuses exact sizes.
        self.assertEqual(models.resolve_canvas(size='2048x1024', model='seedream-5.0-pro')['warnings'], [])
        with self.assertRaises(ValueError):
            models.resolve_canvas(size='512x512', decompose=True)

    def test_tier_plus_aspect_maps_to_official_table_pixels_and_decompose_stays_tier_only(self):
        for tier, rows in models.SPEC['size_table'].items():
            for ratio_label, expected_pixels in rows.items():
                with self.subTest(tier=tier, aspect=ratio_label):
                    canvas = models.resolve_canvas(aspect=ratio_label, resolution=tier, prompt='A cute kitten.')
                    self.assertEqual(canvas['payload'], {'size': expected_pixels})
                    self.assertEqual(canvas['reference_size'], expected_pixels)
                    self.assertEqual(canvas['warnings'], [])
        # Non-table ratio scales cleanly into legal bounds at the tier area.
        wide = models.resolve_canvas(aspect='2:1', resolution='2K', prompt='A cute kitten.')
        self.assertEqual(wide['payload']['size'], '2896x1448')
        self.assertEqual(wide['warnings'], [])
        # Out-of-range aspect clamps to 16:1 / 1:16 with a note instead of raising.
        clamped = models.resolve_canvas(aspect='20:1', resolution='2K', prompt='Panorama.')
        self.assertEqual(clamped['payload']['size'], '8192x512')
        self.assertEqual(clamped['requested_aspect'], '16:1')
        self.assertTrue(any('mapped to 16:1' in item for item in clamped['warnings']))
        # Decomposition still accepts tiers/auto only.
        with self.assertRaises(ValueError):
            models.resolve_canvas(decompose=True, size='1024x1024')
        self.assertEqual(models.resolve_canvas(decompose=True, size='auto')['payload'], {'size': 'auto'})
        self.assertEqual(models.resolve_canvas(decompose=True)['payload'], {'size': '2K'})

    def test_aspect_prompt_precedence_and_reference_dimensions(self):
        # Structured aspect maps directly to official pixels even when prompt omits ratio wording.
        for user_req in (False, True):
            with self.subTest(user_req=user_req):
                canvas = models.resolve_canvas(aspect='3:4', prompt='A cute kitten on sunny grass.', aspect_user_requested=user_req)
                self.assertEqual(canvas['payload'], {'size': '1776x2368'})
                self.assertEqual(canvas['requested_aspect'], '3:4')
                self.assertEqual(canvas['warnings'], [])

        # Non-user-requested fallback aspect yields to an explicit conflicting ratio in prompt with a note.
        fallback_conflict = models.resolve_canvas(aspect='16:9', prompt='Original portrait 9:16.', aspect_user_requested=False)
        self.assertEqual(fallback_conflict['payload'], {'size': '1584x2816'})
        self.assertEqual(fallback_conflict['requested_aspect'], '9:16')
        self.assertTrue(any('in favor of prompt ratio 9:16' in item for item in fallback_conflict['warnings']))

        # Explicit user-requested aspect wins over prompt ratio text.
        explicit_override = models.resolve_canvas(aspect='16:9', prompt='Original portrait 9:16.', aspect_user_requested=True)
        self.assertEqual(explicit_override['payload'], {'size': '2816x1584'})
        self.assertEqual(explicit_override['requested_aspect'], '16:9')
        self.assertEqual(explicit_override['warnings'], [])

        # Prompt ratio & pixel extraction when aspect is omitted.
        self.assertEqual(models.resolve_canvas(prompt='A red teapot, 16:9 composition.')['payload'], {'size': '2816x1584'})
        self.assertEqual(models.resolve_canvas(prompt='输出 1920x1080 的海报')['payload'], {'size': '1920x1080'})
        # Physical units and timestamps are ignored as sizes/ratios.
        self.assertEqual(models.resolve_canvas(prompt='A 200x300 cm wooden table with a clock at 3:30.')['payload'], {'size': '2048x2048'})
        # Unambiguous square wording resolves to 1:1.
        for square_prompt in ('一只可爱的小猫，正方形构图', '方图小猫照片', 'Square composition of a kitten', 'A cute kitten, square.'):
            with self.subTest(prompt=square_prompt):
                canvas = models.resolve_canvas(prompt=square_prompt)
                self.assertEqual(canvas['payload'], {'size': '2048x2048'})
                self.assertEqual(canvas['requested_aspect'], '1:1')
        # Reference image dimensions on edit preserve legal pixels or map out-of-range sizes.
        self.assertEqual(models.resolve_canvas(prompt='Edit lighting.', reference_dimensions=(1920, 1080))['payload'], {'size': '1920x1080'})
        small_ref = models.resolve_canvas(prompt='Edit lighting.', reference_dimensions=(800, 600))
        self.assertEqual(small_ref['payload'], {'size': '1152x864'})
        self.assertTrue(any('Reference image size 800x600' in item for item in small_ref['warnings']))
        tiered_ref = models.resolve_canvas(prompt='Edit lighting.', resolution='1K', reference_dimensions=(1920, 1080))
        self.assertEqual(tiered_ref['payload'], {'size': '1424x800'})


class SeedreamPayloadPreservationTests(unittest.TestCase):
    def test_wire_model_and_prompt_preserved_on_both_roots(self):
        for name in models.TRANSPORTS:
            for wire, family in (('Relay/DoUbAo-Seedream-5_0-PRO:official', 'seedream-5.0-pro'),
                                 ('ep-20261110-private', None)):
                prompt = '  Original composition 16:9.\nKeep every word and spacing.  '
                args = transport.build_parser().parse_args(['generate', '--transport', name,
                    '--base-url', 'https://example.invalid', '--model', wire, '--prompt', prompt,
                    '--aspect', '16:9', '--resolution', '4K', '--output-dir', '.', '--dry-run'])
                before = deepcopy(vars(args))
                with self.subTest(transport=name, wire=wire):
                    payload, canvas, capability = transport.build_payload(args)
                    self.assertEqual(payload['model'], wire)
                    self.assertEqual(payload['prompt'], prompt)
                    self.assertEqual(vars(args), before)
                    self.assertEqual(capability['canonical_model'], family)
                    self.assertEqual(payload['size'], '2816x1584')
                    self.assertNotIn('resolution', payload)
                    self.assertEqual(canvas['reference_size'], '2816x1584')


if __name__ == '__main__':
    unittest.main()
