#!/usr/bin/env python3
"""Build a standalone public Desktop bundle (no profile writes, install, or publish)."""
from __future__ import annotations

import argparse
from pathlib import Path

from harness_plugins import ROOT, payload


def build_package(out: Path, version: str) -> Path:
    out = out.expanduser().resolve()
    if out == ROOT or ROOT in out.parents:
        raise ValueError("Choose an output directory outside the repository")
    if out.exists() and (not out.is_dir() or any(out.iterdir())):
        raise ValueError("Output must be a new or empty directory; existing files will not be replaced")
    files = payload(npm_version=version)
    out.mkdir(parents=True, exist_ok=True)
    for relative, data in files.items():
        path = out / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('xb') as handle:
            handle.write(data)
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--version', required=True, metavar='X.Y.Z')
    parser.add_argument('--out', required=True, type=Path, metavar='EMPTY-PACKAGE-DIR')
    args = parser.parse_args()
    try:
        print(build_package(args.out, args.version))
    except (ValueError, OSError) as error:
        parser.exit(1, f'Build refused: {error}\n')


if __name__ == '__main__':
    main()
