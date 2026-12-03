#!/usr/bin/env python3
"""Verify an unpacked npm artifact offline without installing or modifying a host profile."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

from runtime_store import McpClientSession, _minimal_png_bytes, resolve_node_executable, verify_mcp_end_to_end


def verify_package(package: Path) -> None:
    package = package.resolve(strict=True)
    meta = json.loads((package / '.fmage-build.json').read_bytes())
    manifest = json.loads((package / 'package.json').read_bytes())
    if meta.get('distribution') != 'npm' or manifest['name'] != 'dsh-fmage' or manifest['version'] != meta['version']:
        raise ValueError('Not a matching dsh-fmage public build')
    actual = {p.relative_to(package).as_posix() for p in package.rglob('*') if p.is_file()}
    if actual != set(meta['files']) | {'.fmage-build.json'}:
        raise ValueError('Packed files differ from build inventory')
    digest = hashlib.sha256()
    for path in sorted(meta['files']):
        digest.update(path.encode() + b'\0' + (package / path).read_bytes())
    if digest.hexdigest() != meta['sha256']:
        raise ValueError('Packed files differ from intended build contents')
    command = [str(resolve_node_executable()), str(package / 'mcp/launch.mjs')]
    with tempfile.TemporaryDirectory(prefix='fmage-npm-smoke-') as scratch:
        root = Path(scratch)
        # The fake override points to a second, broken server. An npm package
        # must ignore that local development target and always use its own code.
        decoy = root / 'stale-runtime'
        (decoy / 'mcp').mkdir(parents=True)
        (decoy / 'mcp/server.mjs').write_text('throw new Error("stale external runtime")', encoding='utf-8')
        env = {
            'DSH_HOME': str(root / 'dsh'), 'FMAGE_LOCAL_ROOT': str(root / 'unused'),
            'FMAGE_RUNTIME_DIR': str(decoy), 'FMAGE_SIDEBAR': '1',
            'FMAGE_PYTHON': os.environ.get('FMAGE_PYTHON') or sys.executable,
            'PYTHONDONTWRITEBYTECODE': '1',
        }
        result = verify_mcp_end_to_end(command, cwd=root, env=env, label='Packaged Fmage MCP')
        if Path(result['plugin_root']).resolve() != package:
            raise RuntimeError('Launched MCP outside packed artifact')
        # Verify a real, local offline image operation (not just tools/list),
        # using an isolated first-run data directory rather than a user's config.
        local_env = {**os.environ, **env, 'FMAGE_DATA_HOME': str(root / 'data')}
        local_env.pop('FMAGE_CONFIG', None)
        image = root / '测试 image.png'
        image.write_bytes(_minimal_png_bytes(16, 16))
        with McpClientSession(command, cwd=root, env=local_env) as session:
            session.request('initialize', {'protocolVersion': '2025-11-25', 'capabilities': {}, 'clientInfo': {'name': 'fmage-npm-smoke', 'version': '1'}}, stage='initialize')
            session.notify('notifications/initialized')
            try:
                session.call_tool('get_provider_status', {}, stage='first-run', timeout=30)
            except RuntimeError as error:
                if 'one-time setup' not in str(error):
                    raise
            else:
                raise RuntimeError('Expected a setup prompt on first use')
            config = root / 'data/providers.json'
            if not config.is_file():
                raise RuntimeError('First run did not create a provider config in the host-owned directory')
            data = json.loads(config.read_bytes())
            data['output_dir'] = str(root / 'out')
            config.write_text(json.dumps(data), encoding='utf-8')
            regression = session.call_tool('regress_image', {'image': str(image)}, stage='regress_image', timeout=30)
            output = Path(regression['structuredContent']['output']).resolve()
            if root not in output.parents or not output.read_bytes().startswith(b'\x89PNG\r\n\x1a\n'):
                raise RuntimeError('Local image regression did not produce the expected PNG')
        print(f'{manifest["name"]}@{manifest["version"]}: verified {len(actual)} packed files, {len(result["tools"])} tools, first-run config, two dry-runs, local PNG; no provider requests')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--package', type=Path, required=True, help='Unpacked npm tarball root')
    verify_package(parser.parse_args().package)
