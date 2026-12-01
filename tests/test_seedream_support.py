from __future__ import annotations

import base64
import hashlib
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
sys.path.insert(0, str(ROOT / 'scripts'))
import seedream_models as models
import seedream_transport as transport


def png(alpha=False):
    output = io.BytesIO()
    Image.new('RGBA' if alpha else 'RGB', (512, 512), (20, 40, 60, 100) if alpha else (20, 40, 60)).save(output, 'PNG')
    return output.getvalue()


class ModelTests(unittest.TestCase):
    def test_identity_is_strict_and_opaque_ids_are_not_guessed(self):
        for name, family in {'doubao-seedream-5-0-pro-260628': 'seedream-5.0-pro',
                             'vendor/seedream-5-5-channel': 'seedream-5.5'}.items():
            self.assertEqual(models.model_family(name), family)
        for name in ('ep-20261110-alpha', 'private-model'):
            self.assertIsNone(models.model_family(name))
            self.assertIsNone(models.model_capability(name)['canonical_model'])
        for name in ('seedream-5.50', 'seedream-5-0-pro-lite', 'seedream-5.5-pro',
                     'doubao-seedream-5-0-260128', 'seedream-5.0.1-pro'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                models.model_family(name)
        self.assertNotIn('model_family', transport.build_parser().parse_args([
            'generate', '--transport', 'seedream-ark', '--base-url', 'https://ark.invalid/api/v3',
            '--model', 'ep-opaque', '--output-dir', '.', '--prompt', 'photo']).__dict__)

    def test_js_python_classification_parity(self):
        cases = ['seedream-5-0-pro', 'doubao-5.5', 'ep-opaque', 'seedream-5.50',
                 'seedream-5-0-pro-lite', 'seedream-5.5-pro']
        code = "import {seedreamModelFamily as f} from './mcp/seedream-models.mjs';console.log(JSON.stringify(" + json.dumps(cases) + '.map(x=>{try{return f(x)}catch{return null}})))'
        result = subprocess.run(['node', '--input-type=module', '-e', code], cwd=ROOT, capture_output=True, text=True, check=True)
        expected = [models.recognized_family(name) for name in cases]
        self.assertEqual(json.loads(result.stdout), expected)


class TransportTests(unittest.TestCase):
    def args(self, root, platform='seedream-ark', command='generate', model='seedream-5-0-pro', *extra):
        return transport.build_parser().parse_args([command, '--transport', platform, '--base-url',
            'https://provider.invalid', '--model', model, '--output-dir', str(root), '--prompt', 'An image 16:9', *extra])

    def test_two_urls_keep_their_own_api_roots_and_reject_full_endpoint(self):
        for platform, root in (('seedream-ark', '/api/v3'), ('seedream-compat', '/v1')):
            with self.subTest(platform=platform):
                origin = 'https://provider.invalid'
                self.assertEqual(transport.endpoint(origin, platform, '/images/generations'), origin + root + '/images/generations')
                self.assertEqual(transport.endpoint(origin + root, platform, '/images/generations'), origin + root + '/images/generations')
                for wrong in ('/v1', '/api/v3'):
                    if wrong != root:
                        with self.assertRaisesRegex(ValueError, 'different API root'):
                            transport.endpoint(origin + wrong, platform, '/images/generations')
                with self.assertRaisesRegex(ValueError, 'not a full'):
                    transport.endpoint(origin + root + '/images/generations', platform, '/images/generations')
        for removed in ('seedream-apimart', 'seedream-seedrouter'):
            with self.assertRaises(ValueError):
                transport.endpoint('https://provider.invalid', removed)

    def test_identical_sync_body_for_both_platforms(self):
        with tempfile.TemporaryDirectory() as root:
            bodies = []
            for platform in models.TRANSPORTS:
                args = self.args(root, platform)
                payload, canvas, _ = transport.build_payload(args)
                bodies.append(payload)
                self.assertEqual(payload['size'], '2816x1584')
                self.assertEqual(payload['output_format'], 'png')
                self.assertFalse(payload['watermark'])
                self.assertEqual(payload['background'], 'opaque')
                self.assertEqual(payload['optimize_prompt_options'], {'mode': 'standard'})
                self.assertEqual(payload['response_format'], 'url')
                self.assertFalse(transport.run(self.args(root, platform, 'generate', 'seedream-5-0-pro', '--dry-run'))['async_mode'])
            self.assertEqual(bodies[0], bodies[1])

    def test_opaque_decomposition_controls_are_forwarded_for_platform_validation(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / 'source.png'
            source.write_bytes(png())
            for platform in models.TRANSPORTS:
                args = self.args(root, platform, 'decompose', 'ep-opaque')
                args.image, args.prompt = [str(source)], None
                args.max_images, args.text_recognition = 5, True
                payload, _, capability = transport.build_payload(args)
                self.assertIsNone(capability['canonical_model'])
                self.assertEqual(payload['layer_decomposition_options'], {'max_images': 5, 'text_recognition': True})
                self.assertNotIn('prompt', payload)
                self.assertNotIn('background', payload)
                args.model = 'seedream-5-0-pro'
                with self.assertRaises(ValueError):
                    transport.build_payload(args)

    def test_reference_conversion_and_flatten_preserve_prompt(self):
        with tempfile.TemporaryDirectory() as root:
            source = Path(root) / 'source.png'
            layer = Path(root) / 'layer.png'
            source.write_bytes(png())
            Image.new('RGBA', (512, 512), (255, 0, 0, 128)).save(layer)
            args = self.args(root, command='edit')
            args.image, args.flatten_markup = [str(source)], str(layer)
            payload, _, _ = transport.build_payload(args)
            self.assertEqual(payload['prompt'], args.prompt)
            self.assertTrue(payload['image'].startswith('data:image/png;base64,'))
            with Image.open(io.BytesIO(base64.b64decode(payload['image'].split(',', 1)[1]))) as image:
                self.assertGreater(image.getpixel((0, 0))[0], 100)
            self.assertEqual(source.read_bytes(), png())

    def test_sync_data_rows_and_async_acceptance_never_poll(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {'FMAGE_ACTIVE_API_KEY': 'test-key'}):
            for platform in models.TRANSPORTS:
                args = self.args(root, platform)
                response = {'data': [{'url': 'https://cdn.invalid/result.png'}]}
                with patch.object(transport, 'http_json', return_value=response) as http, \
                     patch.object(transport, 'download_image', return_value=png()):
                    result = transport.run(args)
                self.assertEqual(http.call_count, 1)
                self.assertEqual(result['image_count'], 1)
                self.assertEqual(result['command'], 'generate')
                self.assertTrue(Path(result['images'][0]).is_file())
                with patch.object(transport, 'http_json', return_value={'data': [{'task_id': 'async-1', 'status': 'submitted'}]}) as http:
                    with self.assertRaises(transport.TransportFailure) as failure:
                        transport.run(args)
                self.assertEqual(http.call_count, 1, 'Seedream must never poll')
                self.assertEqual(failure.exception.context['stage'], transport.UNSUPPORTED_ASYNC_STAGE)
                self.assertFalse(failure.exception.context['generation_resubmitted'])

    def test_uncertain_submission_is_checkpointed_and_never_replayed(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {'FMAGE_ACTIVE_API_KEY': 'test-key'}):
            args = self.args(root)
            with patch.object(transport, 'http_json', side_effect=TimeoutError('request timeout')) as http:
                with self.assertRaises(transport.TransportFailure) as failure:
                    transport.run(args)
            http.assert_called_once()
            self.assertEqual(failure.exception.context['stage'], 'submission_uncertain')
            self.assertTrue(Path(failure.exception.context['checkpoint']).is_file())
            args.command, args.remote_task_id = 'recover', failure.exception.context['recovery_id']
            with patch.object(transport, 'http_json') as http, patch.object(transport, 'download_image') as download:
                with self.assertRaisesRegex(ValueError, 'no returned image data'):
                    transport.run(args)
            http.assert_not_called()
            download.assert_not_called()

    def test_failed_inline_delivery_recovers_original_bytes_without_network(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {'FMAGE_ACTIVE_API_KEY': 'test-key'}):
            args = self.args(root, 'seedream-compat', model='ep-opaque')
            response = {'model': 'seedream-5-5', 'data': [{'b64_json': base64.b64encode(png()).decode()}]}
            with patch.object(transport, 'http_json', return_value=response), \
                 patch.object(transport, 'save_bytes', side_effect=OSError('disk temporarily unavailable')):
                with self.assertRaises(transport.TransportFailure) as failure:
                    transport.run(args)
            self.assertEqual(failure.exception.context['stage'], 'download_failed')
            args.command, args.remote_task_id = 'recover', failure.exception.context['recovery_id']
            checkpoint = Path(failure.exception.context['checkpoint'])
            persisted = json.loads(checkpoint.read_text())
            self.assertNotIn('b64_json', persisted['result_rows'][0])
            self.assertTrue((checkpoint.parent / persisted['result_rows'][0]['local_image']).is_file())
            with patch.object(transport, 'http_json') as http, patch.object(transport, 'download_image') as download:
                result = transport.run(args)
            http.assert_not_called()
            download.assert_not_called()
            self.assertEqual(Path(result['images'][0]).read_bytes(), png())
            self.assertEqual(result['model'], 'ep-opaque')
            self.assertEqual(result['model_family'], 'seedream-5.5')
            self.assertEqual(result['model_family_source'], 'response')
            self.assertFalse(result['generation_resubmitted'])

    def test_partial_layer_download_reuses_saved_files_and_preserves_auth_boundary(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {'FMAGE_ACTIVE_API_KEY': 'test-key'}):
            source = Path(root) / 'source.png'
            source.write_bytes(png())
            args = self.args(root, 'seedream-compat', 'decompose', 'seedream-5-5')
            args.image = [str(source)]
            response = {'data': [{'url': 'https://cdn.invalid/base.png'},
                                 {'url': 'https://cdn.invalid/layer.png', 'z_index': 1}]}
            with patch.object(transport, 'http_json', return_value=response), \
                 patch.object(transport, 'download_image', side_effect=[png(), TimeoutError('CDN timeout')]):
                with self.assertRaises(transport.TransportFailure) as failure:
                    transport.run(args)
            checkpoint = Path(failure.exception.context['checkpoint'])
            before = json.loads(checkpoint.read_text())
            original = before['saved_images']['0']
            args.command, args.remote_task_id = 'recover', before['recovery_id']
            with patch.dict(os.environ, {'FMAGE_ACTIVE_API_KEY': 'different-key'}), \
                 patch.object(transport, 'http_json') as http:
                with self.assertRaisesRegex(ValueError, 'original service URL and submission API key'):
                    transport.run(args)
                http.assert_not_called()
            with patch.object(transport, 'http_json') as http, \
                 patch.object(transport, 'download_image', return_value=png(alpha=True)) as download:
                result = transport.run(args)
            http.assert_not_called()
            download.assert_called_once_with('https://cdn.invalid/layer.png', args.timeout, user_agent='fmage-seedream/1.0')
            self.assertEqual(result['images'][0], original)
            self.assertEqual(result['layer_count'], 1)

    def test_legacy_checkpoint_without_request_recovers_multiple_layers_as_decompose(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {'FMAGE_ACTIVE_API_KEY': 'test-key'}):
            args = self.args(root, 'seedream-compat', 'recover', 'seedream-5-5')
            args.remote_task_id = 'seedream-legacy'
            folder = Path(root) / args.remote_task_id
            folder.mkdir()
            checkpoint = folder / 'remote-task.json'
            checkpoint.write_text(json.dumps({
                'transport': 'seedream-compat', 'model': 'seedream-5-5', 'command': 'generate',
                'recovery_id': args.remote_task_id, 'base_url': transport.endpoint(args.base_url, args.transport),
                'credential_fingerprint': hashlib.sha256(os.environ['FMAGE_ACTIVE_API_KEY'].encode()).hexdigest(),
                'result_rows': [{'url': 'https://cdn.invalid/base.png'}, {'url': 'https://cdn.invalid/layer.png', 'z_index': 1}],
                'stage': 'downloading',
            }))
            with patch.object(transport, 'http_json') as http, patch.object(transport, 'download_image', side_effect=[png(), png(alpha=True)]):
                result = transport.run(args)
            http.assert_not_called()
            self.assertEqual(result['command'], 'decompose')
            self.assertEqual(result['layer_count'], 1)
            self.assertEqual(len(result['layers']), 2)
            self.assertFalse(result['generation_resubmitted'])


if __name__ == '__main__':
    unittest.main()
