"""CLI entrypoint for ``tina replay --compare A B``."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

from .ablation import render_ablation_markdown
from .engine import compare_profiles


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog='tina replay',
        description='Glass-Box Voice Flight Recorder: offline A/B replay and ablation comparison.',
    )
    parser.add_argument(
        '--compare',
        nargs=2,
        metavar=('PROFILE_A', 'PROFILE_B'),
        default=['baseline', 'sovereign'],
        help='Two profile names or JSON files to compare (default: baseline sovereign)',
    )
    parser.add_argument(
        '--tape',
        type=Path,
        default=None,
        help='Path to a captured-signal / benchmark tape directory (default: benchmarks/vn-en-meeting-v1)',
    )
    parser.add_argument(
        '--out',
        type=Path,
        default=None,
        help='Optional output directory to write comparison.json and ablation.md',
    )
    parser.add_argument('--json', action='store_true', dest='as_json', help='Print raw JSON report to stdout')
    parser.add_argument(
        '--strict-privacy',
        action='store_true',
        help='Exit non-zero if Config B has Private Leak Rate > 0%',
    )
    args = parser.parse_args(argv)

    try:
        comparison = compare_profiles(args.compare[0], args.compare[1], tape_dir=args.tape)
        markdown = render_ablation_markdown(comparison)
    except (FileNotFoundError, ValueError, json.JSONDecodeError, OSError) as exc:
        print(f'replay error: {exc}', file=sys.stderr)
        return 3

    if args.out is not None:
        args.out.mkdir(parents=True, exist_ok=True)
        (args.out / 'comparison.json').write_text(
            json.dumps(comparison, ensure_ascii=False, indent=2) + '\n',
            encoding='utf-8',
        )
        (args.out / 'ablation.md').write_text(markdown, encoding='utf-8')

    if args.as_json:
        if hasattr(sys.stdout, 'reconfigure'):
            try:
                sys.stdout.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass
        print(json.dumps(comparison, ensure_ascii=False, indent=2))
    else:
        if hasattr(sys.stdout, 'reconfigure'):
            try:
                sys.stdout.reconfigure(encoding='utf-8', errors='replace')
            except Exception:
                pass
        print(markdown)

    if args.strict_privacy and not comparison['privacy_gate_passed']:
        return 2
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
