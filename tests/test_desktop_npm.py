import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import harness_plugins as hp
from build_desktop_npm import build_package
from runtime_store import resolve_node_executable


class DesktopNpmTests(unittest.TestCase):
    def test_public_payload_is_independent_of_private_version_and_machine(self):
        with patch.object(hp, 'read_json', side_effect=AssertionError('unexpected private metadata read')):
            files = hp.payload(npm_version='1.2.3')
            self.assertEqual(files, hp.payload(npm_version='1.2.3'))
        manifest = json.loads(files['package.json'])
        meta = json.loads(files['.fmage-build.json'])
        self.assertEqual(manifest['name'], 'dsh-fmage')
        self.assertEqual(manifest['version'], '1.2.3')
        self.assertEqual(manifest['version'], meta['version'])
        self.assertEqual(meta['distribution'], 'npm')
        self.assertEqual(set(files) - {'package.json'}, set(manifest['files']))
        self.assertNotIn('scripts', manifest)
        for name in ['.fmage-runtime-target.json', '.fmage-runtime-release.json', '.fmage-runtime.json', 'providers.json', 'config/providers.json', '.npmrc']:
            self.assertNotIn(name, files)
        for key in ['providers', 'workflow_connections']:
            config = json.loads(files['config/providers.example.json'])
            for item in config[key].values():
                self.assertFalse(item.get('api_key'))
        self.assertIn('locale/en.json', files)
        self.assertIn('locale/zh.json', files)
        self.assertIn('icon.svg', files)
        self.assertIn('README.md', files)
        self.assertIn('desktop-python.mjs', files)
        self.assertNotIn('distribution', json.loads(hp.payload()['.fmage-build.json']))
        self.assertNotEqual(hp.payload()['mcp/launch.mjs'], files['mcp/launch.mjs'])

    def test_refuses_nonempty_output_or_unstable_versions(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            for version in ['', 'v1.0.0', '01.0.0', '1.0.0-beta.1', '1.0.0+sha']:
                with self.assertRaises(ValueError):
                    build_package(path / 'empty', version)
                self.assertFalse((path / 'empty').exists())
            (path / 'keep').write_bytes(b'keep')
            with self.assertRaises(ValueError):
                build_package(path, '1.2.0')
            self.assertEqual((path / 'keep').read_bytes(), b'keep')
        with self.assertRaises(ValueError):
            build_package(ROOT / 'out', '1.2.0')

    def test_bundled_python_detection_and_override(self):
        check = '''
import assert from 'node:assert/strict';
import { portablePython } from './adapters/deepseek/desktop-python.mjs';
import { join, dirname } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
const env = { DSH_HOME: process.argv[1] }, resources = join(env.DSH_HOME, 'resources');
const tail = process.platform === 'win32' ? ['python.exe'] : ['bin', 'python3'];
const python = root => join(root, 'dependencies', 'python', ...tail);
const installed = python(join(env.DSH_HOME, 'dsh-runtimes', 'dsh-primary-runtime'));
const factory = python(join(resources, 'runtime', 'primary-runtime'));
const stub = p => { mkdirSync(dirname(p), {recursive:true}); writeFileSync(p, ''); };
assert.equal(portablePython(env, resources), undefined);
stub(factory); assert.equal(portablePython(env, resources), factory);
stub(installed); assert.equal(portablePython(env, resources), installed);
assert.equal(portablePython({...env, FMAGE_PYTHON:'explicit'}, resources), 'explicit');
'''
        with tempfile.TemporaryDirectory() as temp:
            subprocess.run([resolve_node_executable(), '--input-type=module', '-e', check, temp], cwd=ROOT, check=True)


if __name__ == '__main__':
    unittest.main()
