"""Wire-level Seedream relay contract and official canvas bounds."""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import seedream_images_transport as sync
import seedream_images_async_transport as asynchronous
from seedream_models import SPEC


class SeedreamImagesContractTests(unittest.TestCase):
    def args(self, module=sync, *extra):
        return module.build_parser().parse_args([
            'generate', '--model', 'seedream-5.5', '--base-url', 'https://example.invalid/v1',
            '--prompt', 'A red teapot, 16:9 composition.', '--dry-run', *extra,
        ])

    def test_default_is_model_selected_2k_and_no_gpt_controls(self):
        result = sync.run_generate(self.args())
        self.assertEqual(result['endpoint'], 'https://example.invalid/v1/images/generations')
        self.assertEqual(result['request'], {
            'model': 'seedream-5.5', 'prompt': 'A red teapot, 16:9 composition.',
            'size': '2K', 'background': 'opaque', 'output_format': 'png',
        })

    def test_tier_is_not_converted_to_reference_pixels(self):
        for tier in ['1K', '1.5K', '2K']:
            result = sync.run_generate(self.args(sync, '--resolution', tier, '--aspect', '16:9'))
            self.assertEqual(result['request']['size'], tier)
            self.assertEqual(result['request']['prompt'], 'A red teapot, 16:9 composition.')
        result = sync.run_generate(self.args(sync, '--resolution', '4k'))
        self.assertEqual(result['request']['size'], '2K')
        self.assertTrue(any('Mapped' in n for n in result['notes']))

    def test_exact_pixels_are_preserved_without_gpt_rounding(self):
        # seedream-5.5 accepts 921600..8294400 total pixels per the official size rules.
        for size in ['2880x1440', '1280x720', '2150x2150', '1025x1025', '4000x250', '2880x2880', '2151x2151']:
            result = sync.run_generate(self.args(sync, '--size', size))
            self.assertEqual(result['request']['size'], size)
            self.assertFalse(any('reverse-mapped' in n for n in result['notes']))

    def test_invalid_exact_pixels_are_reverse_mapped_before_submission(self):
        for size, expected in [('512x512', '1024x1024'), ('2881x2881', '2880x2880'), ('4096x250', None)]:
            with self.subTest(size=size):
                result = sync.run_generate(self.args(sync, '--size', size))
                mapped = result['request']['size']
                if expected:
                    self.assertEqual(mapped, expected)
                width, height = map(int, mapped.split('x'))
                self.assertTrue(921600 <= width * height <= 8294400 and 1 / 16 <= width / height <= 16)
                self.assertTrue(any('reverse-mapped' in n for n in result['notes']), result['notes'])
        with self.assertRaises(ValueError):
            sync.run_generate(self.args(sync, '--size', '0x1920'))

    def test_reference_table_values_all_satisfy_official_bounds(self):
        for rows in SPEC['size_table'].values():
            for size in rows.values():
                result = sync.run_generate(self.args(sync, '--size', size))
                self.assertEqual(result['request']['size'], size)

    def test_quality_is_omitted_and_transparency_is_protected(self):
        result = sync.run_generate(self.args(sync, '--quality', 'max', '--background', 'transparent'))
        self.assertNotIn('quality', result['request'])
        self.assertNotIn('moderation', result['request'])
        self.assertEqual(result['request']['background'], 'transparent')
        self.assertEqual(result['request']['output_format'], 'png')
        self.assertEqual(sync.protected_output_fields(self.args(sync, '--background', 'transparent')), {'background', 'output_format'})
        for fields in [('--background', 'transparent', '--output-format', 'jpeg'), ('--complexity', 'high'), ('--output-compression', '80')]:
            with self.assertRaises(ValueError):
                sync.run_generate(self.args(sync, *fields))

    def test_async_submits_same_body_and_only_polls_existing_task(self):
        result = asynchronous.run_generate(self.args(asynchronous, '--background', 'transparent'))
        self.assertEqual(result['endpoint'], 'https://example.invalid/v1/images/generations?async=true')
        self.assertEqual(result['request'], sync.run_generate(self.args(sync, '--background', 'transparent'))['request'])
        self.assertEqual(result['remote_async']['status_endpoint'], 'https://example.invalid/v1/images/tasks/{task_id}?response_format=b64_json')
        self.assertNotIn('response_format', result['request'])

    def test_async_host_root_and_unsupported_roots_are_explicit(self):
        self.assertEqual(asynchronous.submission_endpoint('https://example.invalid', 'generate'), 'https://example.invalid/v1/images/generations?async=true')
        self.assertEqual(asynchronous.task_status_endpoint('https://example.invalid', 'task-test', 'b64_json'), 'https://example.invalid/v1/images/tasks/task-test?response_format=b64_json')
        for base in ['https://example.invalid/api/v3', 'https://example.invalid/v2', 'https://example.invalid/v1/images/generations', 'https://example.invalid/v1?q=x']:
            with self.subTest(base=base):
                with self.assertRaises(ValueError):
                    sync.endpoint(base, '/images/generations')
                with self.assertRaises(ValueError):
                    asynchronous.submission_endpoint(base, 'generate')

    def test_aspect_must_already_be_in_prompt(self):
        with self.assertRaisesRegex(ValueError, 'Prompt was not changed'):
            sync.run_generate(self.args(sync, '--aspect', '9:16'))

    def test_non_user_requested_aspect_omission_is_ignored_without_rewriting_prompt(self):
        for module in (sync, asynchronous):
            with self.subTest(module=module.__name__):
                plain = module.build_parser().parse_args([
                    'generate', '--model', 'seedream-5.5', '--base-url', 'https://example.invalid/v1',
                    '--prompt', 'A cute kitten on sunny grass.', '--aspect', '1:1', '--dry-run',
                ])
                result = module.run_generate(plain)
                self.assertEqual(result['request']['size'], '2K')
                self.assertEqual(result['request']['prompt'], 'A cute kitten on sunny grass.')
                self.assertTrue(any('Ignored aspect="1:1"' in note for note in result['notes']))

                explicit = module.build_parser().parse_args([
                    'generate', '--model', 'seedream-5.5', '--base-url', 'https://example.invalid/v1',
                    '--prompt', 'A cute kitten on sunny grass.', '--aspect', '1:1',
                    '--aspect-user-requested', '--dry-run',
                ])
                with self.assertRaisesRegex(ValueError, 'Prompt was not changed'):
                    module.run_generate(explicit)

                square = module.build_parser().parse_args([
                    'generate', '--model', 'seedream-5.5', '--base-url', 'https://example.invalid/v1',
                    '--prompt', '一只可爱的小猫，正方形构图', '--aspect', '1:1',
                    '--aspect-user-requested', '--dry-run',
                ])
                square_result = module.run_generate(square)
                self.assertEqual(square_result['request']['size'], '2K')
                self.assertEqual(square_result['notes'], [])


if __name__ == '__main__':
    unittest.main()
