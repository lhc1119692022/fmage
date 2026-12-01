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
        for requested, expected in ((None, '2K'), ('1K', '1K'), ('1.5K', '1.5K'), ('4K', '2K'),
                                    ('1.7K', '1.5K'), ('2048px', '2K')):
            with self.subTest(requested=requested):
                self.assertEqual(models.resolve_canvas(resolution=requested)['payload'], {'size': expected})
        for value in ('0K', 'garbage'):
            with self.assertRaises(ValueError):
                models.resolve_canvas(resolution=value)
        below = models.resolve_canvas(resolution='512px')
        self.assertEqual(below['payload'], {'size': '1K'})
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

    def test_aspect_is_prompt_only_on_both_roots(self):
        for name in models.TRANSPORTS:
            with self.subTest(transport=name):
                canvas = models.resolve_canvas(aspect='16:9', resolution='4K', prompt='Original composition 16:9.')
                self.assertEqual(canvas['payload'], {'size': '2K'})
                self.assertEqual(canvas['reference_size'], '2816x1584')
                with self.assertRaises(ValueError):
                    models.resolve_canvas(aspect='16:9', prompt='Original portrait 9:16.')
                self.assertEqual(models.resolve_canvas(size='1920x1080', aspect='16:9')['payload'], {'size': '1920x1080'})
        with self.assertRaises(ValueError):
            models.resolve_canvas(decompose=True, size='1024x1024')
        self.assertEqual(models.resolve_canvas(decompose=True, size='auto')['payload'], {'size': 'auto'})

    def test_aspect_user_requested_omission_conflict_and_semantic_square(self):
        # Model-chosen aspect without a prompt ratio is ignored with a warning and keeps 2K.
        ignored = models.resolve_canvas(aspect='1:1', prompt='A cute kitten on sunny grass.')
        self.assertEqual(ignored['payload'], {'size': '2K'})
        self.assertIsNone(ignored['requested_aspect'])
        self.assertIsNone(ignored['reference_size'])
        self.assertTrue(any('Ignored aspect="1:1"' in item for item in ignored['warnings']))

        # Explicit user-requested aspect without prompt wording is still rejected.
        with self.assertRaisesRegex(ValueError, 'Prompt was not changed'):
            models.resolve_canvas(aspect='1:1', prompt='A cute kitten on sunny grass.', aspect_user_requested=True)

        # Prompt ratio conflict is always rejected, even when aspect_user_requested is false.
        with self.assertRaisesRegex(ValueError, '9:16 instead of 16:9.*Prompt was not changed'):
            models.resolve_canvas(aspect='16:9', prompt='Original portrait 9:16.', aspect_user_requested=False)

        # Unambiguous square wording satisfies 1:1 even when explicitly requested.
        for square_prompt in ('一只可爱的小猫，正方形构图', '方图小猫照片', 'Square composition of a kitten', 'A cute kitten, square.'):
            with self.subTest(prompt=square_prompt):
                canvas = models.resolve_canvas(aspect='1:1', prompt=square_prompt, aspect_user_requested=True)
                self.assertEqual(canvas['payload'], {'size': '2K'})
                self.assertEqual(canvas['requested_aspect'], '1:1')
                self.assertEqual(canvas['reference_size'], '2048x2048')
                self.assertEqual(canvas['warnings'], [])

        # Place names, negated square, and ambiguous orientation words do not satisfy an explicit aspect.
        for non_matching in (
            ('1:1', 'A cat in Times Square.'),
            ('1:1', 'A cat in the town square.'),
            ('1:1', '不要正方形，一只可爱的小猫'),
            ('16:9', '一只可爱的小猫，横屏构图'),
        ):
            with self.subTest(case=non_matching), self.assertRaises(ValueError):
                models.resolve_canvas(aspect=non_matching[0], prompt=non_matching[1], aspect_user_requested=True)

        # Timestamps and negated ratios are not mistaken for conflicting prompt ratios.
        for safe_prompt in ('A clock showing 3:30 on a wall.', '不要9:16，一只可爱的小猫'):
            with self.subTest(safe_prompt=safe_prompt):
                canvas = models.resolve_canvas(aspect='1:1', prompt=safe_prompt, aspect_user_requested=False)
                self.assertEqual(canvas['payload'], {'size': '2K'})
                self.assertTrue(any('Ignored aspect="1:1"' in item for item in canvas['warnings']))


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
                    self.assertEqual(payload['size'], '2K')
                    self.assertNotIn('resolution', payload)
                    self.assertEqual(canvas['reference_size'], '2816x1584')


if __name__ == '__main__':
    unittest.main()
