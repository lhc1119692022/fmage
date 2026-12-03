"""Contract for installing the repository itself as the Desktop Git package."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import harness_plugins as hp
from runtime_store import resolve_node_executable, verify_mcp_end_to_end


class GitBundleTests(unittest.TestCase):
    def test_git_package_contents_and_install_contract(self):
        manifest = json.loads((ROOT / 'package.json').read_bytes())
        self.assertEqual(manifest['name'], 'dsh-fmage')
        self.assertRegex(manifest['version'], r'^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')
        self.assertNotIn('scripts', manifest)
        self.assertEqual(manifest['dsh']['client']['platform'], 'web')
        npm = shutil.which('npm.cmd' if os.name == 'nt' else 'npm')
        self.assertIsNotNone(npm, 'npm is required to verify the Git package file list')
        listing = subprocess.run([npm, 'pack', '--dry-run', '--ignore-scripts', '--json'], cwd=ROOT,
                                 capture_output=True, text=True, encoding='utf-8', check=True)
        names = {item['path'] for item in json.loads(listing.stdout)[0]['files']}
        for entry in ['.', './client', './icon', './package.json']:
            self.assertIn(manifest['exports'][entry].removeprefix('./'), names)
        self.assertIn(manifest['dsh']['bundle']['patch'].removeprefix('./'), names)
        self.assertIn('adapters/deepseek/npm-launch.mjs', names)
        self.assertIn('adapters/deepseek/source-skills.mjs', names)
        for file in (ROOT / 'adapters/deepseek/skill-text').iterdir():
            self.assertIn(file.relative_to(ROOT).as_posix(), names)
        for name in hp.SKILLS:
            self.assertIn(f'skills/{name}/SKILL.md', names)
        flat = hp.payload(npm_version='1.2.3')
        for path in flat:
            if path.startswith(('config/', 'scripts/', 'skills/', 'locale/')) or path.startswith('mcp/') and path != 'mcp/launch.mjs':
                self.assertIn(path, names)
        self.assertNotIn('config/providers.json', names)
        self.assertFalse(any(path.startswith(('.git/', '.codex-plugin/', '.github/', 'tests/', 'dist/')) for path in names))
        self.assertFalse(any(path.endswith(('.tgz', '.pyc')) for path in names))
        self.assertNotIn('.fmage-runtime-target.json', names)
        self.assertNotIn('.fmage-build.json', names)

    def test_git_skill_content_catalog_and_references_match_built_adapter(self):
        script = '''
import { readFile } from 'node:fs/promises';
import { sourceContent } from './adapters/deepseek/source-skills.mjs';
const catalog = JSON.parse(await readFile('adapters/deepseek/skills.json', 'utf8'));
const skills = {};
for (const {name} of catalog) {
  skills[name] = await sourceContent(name, await readFile(`skills/${name}/SKILL.md`, 'utf8'));
}
console.log(JSON.stringify({skills, catalog}));
'''
        run = subprocess.run([resolve_node_executable(), '--input-type=module', '-e', script],
                             cwd=ROOT, capture_output=True, text=True, encoding='utf-8', check=True)
        actual = json.loads(run.stdout)
        built = hp.payload(npm_version='1.2.3')
        self.assertEqual(actual['catalog'], json.loads(built['catalog.json']))
        for name, content in actual['skills'].items():
            with self.subTest(skill=name):
                text = built[f'skills/{name}/SKILL.md'].decode('utf-8')
                self.assertEqual(content, re.sub(r'^---\n.*?\n---\n', '', text, count=1, flags=re.S))
        # References are passed through resourceBase (read directly from the
        # package). Keep them host-neutral rather than writing a converted copy
        # to a user's install directory. A new incompatible reference fails CI.
        for path in ROOT.glob('skills/*/references/*.md'):
            relative = path.relative_to(ROOT).as_posix()
            self.assertEqual(path.read_text(encoding='utf-8'), built[relative].decode('utf-8'), relative)

    def test_git_launcher_starts_repo_server_from_foreign_workdir(self):
        with tempfile.TemporaryDirectory(prefix='git-bundle-smoke-') as temp:
            result = verify_mcp_end_to_end(
                [str(resolve_node_executable()), str(ROOT / 'adapters/deepseek/npm-launch.mjs')],
                cwd=Path(temp), env={'FMAGE_PYTHON': sys.executable, 'FMAGE_SIDEBAR': '1',
                                     'FMAGE_LOCAL_ROOT': temp, 'FMAGE_RUNTIME_DIR': temp},
                expected_tools=hp.EXPECTED_MCP_TOOL_NAMES, label='Git Desktop bundle')
            self.assertEqual(Path(result['plugin_root']).resolve(), ROOT)


if __name__ == '__main__':
    unittest.main()
