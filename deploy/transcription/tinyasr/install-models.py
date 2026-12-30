#!/usr/bin/env python3
"""Download, SHA-256 verify, and safely decompress pinned TinyASR model assets."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
MANIFEST_PATH = HERE / 'model-assets.json'
INSTALLED_STATE = '.installed-manifest.json'
CHUNK_BYTES = 1024 * 1024


def sha256_file(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open('rb') as handle:
        while True:
            chunk = handle.read(CHUNK_BYTES)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest()


def _refuse_symlink(path: Path) -> None:
    if path.is_symlink():
        raise ValueError(f'Refusing symlink path: {path}')


def _validate_manifest_segment(label: str, value: str) -> str:
    if not isinstance(value, str) or not value or any(ch.isspace() for ch in value) or '..' in value.split('/'):
        raise ValueError(f'Invalid {label} in manifest')
    return value


def _download_verified_gz(url: str, target_gz: Path, expected_sha256: str, max_bytes: int) -> None:
    if not url.startswith('https://'):
        raise ValueError('Download URL must use https://')
    _refuse_symlink(target_gz)
    tmp_gz = target_gz.with_name(target_gz.name + '.part')
    _refuse_symlink(tmp_gz)
    hasher = hashlib.sha256()
    total = 0
    try:
        with urllib.request.urlopen(url, timeout=120) as resp, tmp_gz.open('wb') as out:
            while True:
                chunk = resp.read(CHUNK_BYTES)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError(f'Download exceeds size limit for {target_gz.name}')
                hasher.update(chunk)
                out.write(chunk)
        digest = hasher.hexdigest()
        if digest != expected_sha256:
            raise ValueError(
                f'Checksum mismatch for {target_gz.name}: expected {expected_sha256}, got {digest}'
            )
        tmp_gz.replace(target_gz)
    finally:
        tmp_gz.unlink(missing_ok=True)


def _decompress_bounded(source_gz: Path, target: Path, max_uncompressed_bytes: int) -> str:
    _refuse_symlink(source_gz)
    _refuse_symlink(target)
    tmp = target.with_name(target.name + '.part')
    _refuse_symlink(tmp)
    hasher = hashlib.sha256()
    total = 0
    try:
        with gzip.open(source_gz, 'rb') as gz_in, tmp.open('wb') as out:
            while True:
                chunk = gz_in.read(CHUNK_BYTES)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_uncompressed_bytes:
                    raise ValueError(
                        f'Decompressed asset exceeds bound ({max_uncompressed_bytes} bytes): {target.name}'
                    )
                hasher.update(chunk)
                out.write(chunk)
        if total == 0:
            raise ValueError(f'Decompressed asset is empty: {target.name}')
        tmp.replace(target)
        return hasher.hexdigest()
    finally:
        tmp.unlink(missing_ok=True)


def install_assets(directory: Path, *, manifest: dict | None = None, keep_archives: bool = False) -> dict[str, str]:
    manifest = manifest or json.loads(MANIFEST_PATH.read_text(encoding='utf-8'))
    models_cfg = manifest['models']
    repo = _validate_manifest_segment('repo', models_cfg['repo'])
    revision = _validate_manifest_segment('revision', models_cfg['revision'])

    directory.mkdir(parents=True, exist_ok=True)
    state_path = directory / INSTALLED_STATE
    _refuse_symlink(state_path)
    state: dict[str, dict[str, str]] = {}
    if state_path.is_file():
        try:
            loaded = json.loads(state_path.read_text(encoding='utf-8'))
            if isinstance(loaded, dict):
                state = loaded
        except ValueError:
            state = {}

    verified_outputs: dict[str, str] = {}
    for remote_rel, spec in models_cfg['files'].items():
        _validate_manifest_segment('remote_rel', remote_rel)
        output_name = spec['output']
        if '/' in output_name or '\\' in output_name or output_name in ('.', '..'):
            raise ValueError(f'Invalid output filename in manifest: {output_name}')
        expected_gz_sha = spec['sha256']
        expected_gz_size = int(spec['size'])
        max_uncompressed = int(spec['max_uncompressed_bytes'])

        out_path = directory / output_name
        _refuse_symlink(out_path)
        prev = state.get(output_name)
        if (
            out_path.is_file()
            and isinstance(prev, dict)
            and prev.get('source_sha256') == expected_gz_sha
            and prev.get('output_sha256')
            and sha256_file(out_path) == prev['output_sha256']
        ):
            verified_outputs[output_name] = prev['output_sha256']
            print(f'Verified cached {output_name}', flush=True)
            continue

        gz_path = directory / (output_name + '.gz')
        if gz_path.is_file() and sha256_file(gz_path) == expected_gz_sha:
            print(f'Using verified archive {gz_path.name}', flush=True)
        else:
            url = f'https://huggingface.co/{repo}/resolve/{revision}/{remote_rel}'
            print(f'Downloading {remote_rel} ...', flush=True)
            _download_verified_gz(url, gz_path, expected_gz_sha, max_bytes=expected_gz_size + 1024)

        out_sha = _decompress_bounded(gz_path, out_path, max_uncompressed)
        if not keep_archives:
            gz_path.unlink(missing_ok=True)
        state[output_name] = {
            'source': remote_rel,
            'source_sha256': expected_gz_sha,
            'output_sha256': out_sha,
        }
        verified_outputs[output_name] = out_sha
        print(f'Installed {output_name}', flush=True)

    tmp_state = state_path.with_name(state_path.name + '.part')
    tmp_state.write_text(json.dumps(state, indent=2, sort_keys=True) + '\n', encoding='utf-8')
    tmp_state.replace(state_path)
    return verified_outputs


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=HERE.parent / 'models/tinyasr')
    parser.add_argument('--keep-archives', action='store_true', help='Keep verified .gz archives after extracting')
    args = parser.parse_args()
    install_assets(args.directory, keep_archives=args.keep_archives)
    print(f'TinyASR assets ready: {args.directory}', flush=True)


if __name__ == '__main__':
    main()
