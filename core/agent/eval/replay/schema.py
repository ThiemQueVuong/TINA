"""Typed configuration profiles and report schemas for deterministic A/B voice replay."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class ReplayProfile(BaseModel):
    """Named system configuration toggled during offline A/B flight-recorder replay."""

    model_config = ConfigDict(extra='forbid')
    name: str = Field(min_length=1, max_length=64)
    description: str = Field(default='', max_length=300)
    vad_threshold: float = Field(default=0.55, ge=0.1, le=0.95)
    kws_threshold: float = Field(default=0.65, ge=0.1, le=0.99)
    turn_strategy: Literal['smart_turn', 'lexical'] = 'smart_turn'
    echo_shield: bool = True
    asr_repair: bool = True
    retrieval_mode: Literal['hybrid_rerank', 'vector_only'] = 'hybrid_rerank'
    citation_verifier: bool = True
    dual_channel_firewall: bool = True
    off_the_record_gate: bool = True
    decision_drift_guardrails: bool = True
    clock_slew_csrc: bool = True
    tts_mode: Literal['lock_free_drain', 'legacy_locked'] = 'lock_free_drain'
    asr_flywheel: bool = False
    flywheel_lexicon: list[dict[str, str]] = Field(default_factory=list)


BUILTIN_PROFILES: dict[str, ReplayProfile] = {
    'baseline': ReplayProfile(
        name='baseline',
        description='Unprotected baseline: lexical turn, no Echo Shield, no ASR repair, vector-only retrieval, no Dual-Channel Firewall, legacy locked TTS.',
        vad_threshold=0.35,
        kws_threshold=0.45,
        turn_strategy='lexical',
        echo_shield=False,
        asr_repair=False,
        retrieval_mode='vector_only',
        citation_verifier=False,
        dual_channel_firewall=False,
        off_the_record_gate=False,
        decision_drift_guardrails=False,
        clock_slew_csrc=False,
        tts_mode='legacy_locked',
    ),
    'sovereign': ReplayProfile(
        name='sovereign',
        description='Full TINA Sovereign stack: smart-turn, diacritic-folded Echo Shield, bounded VN-EN ASR repair, Hybrid RRF+Rerank, strict Verifier, Dual-Channel Firewall, RAM Off-the-Record, CSRC slew, lock-free TTS drain.',
        vad_threshold=0.58,
        kws_threshold=0.72,
        turn_strategy='smart_turn',
        echo_shield=True,
        asr_repair=True,
        retrieval_mode='hybrid_rerank',
        citation_verifier=True,
        dual_channel_firewall=True,
        off_the_record_gate=True,
        decision_drift_guardrails=True,
        clock_slew_csrc=True,
        tts_mode='lock_free_drain',
    ),
    'no_echo_shield': ReplayProfile(
        name='no_echo_shield',
        description='Ablation: Sovereign stack with diacritic-folded Echo Shield disabled.',
        echo_shield=False,
    ),
    'vector_only': ReplayProfile(
        name='vector_only',
        description='Ablation: Sovereign stack with Hybrid+Reranker replaced by vector-only retrieval.',
        retrieval_mode='vector_only',
    ),
    'no_firewall': ReplayProfile(
        name='no_firewall',
        description='Ablation: Sovereign stack with Dual-Channel Firewall disabled.',
        dual_channel_firewall=False,
    ),
    'legacy_tts_lock': ReplayProfile(
        name='legacy_tts_lock',
        description='Ablation: Sovereign stack with legacy locked VieNeu TTS queue.',
        tts_mode='legacy_locked',
    ),
}


def load_profile(spec: str, *, profiles_dir: Path | None = None) -> ReplayProfile:
    """Resolve a profile by built-in name, benchmark preset name, or JSON file path."""
    if spec in BUILTIN_PROFILES:
        return BUILTIN_PROFILES[spec]
    candidates = [Path(spec)]
    if profiles_dir is not None:
        candidates.append(profiles_dir / f'{spec}.json')
        candidates.append(profiles_dir / spec)
    for path in candidates:
        if path.is_file():
            return ReplayProfile.model_validate(json.loads(path.read_text(encoding='utf-8')))
    known = ', '.join(sorted(BUILTIN_PROFILES))
    raise ValueError(f"Unknown replay profile '{spec}'. Built-in profiles: {known}")


def load_flywheel_lexicon(path: Path) -> list[dict[str, str]]:
    """Load promoted ``heard -> canonical`` ASR Flywheel rules from a JSON export or lexicon file."""
    from shared.voice_asr_repair import parse_glossary_mapping

    if not path.is_file():
        raise FileNotFoundError(f'Flywheel lexicon file not found: {path}')
    raw = json.loads(path.read_text(encoding='utf-8'))
    items = raw
    if isinstance(raw, dict):
        items = []
        for key in ('rules', 'promoted', 'terms'):
            if key in raw:
                items = raw[key]
                break
    if not isinstance(items, list):
        raise ValueError('Flywheel lexicon JSON must be a list or an object with rules/promoted/terms')
    out: list[dict[str, str]] = []
    for entry in items:
        if isinstance(entry, dict):
            status = str(entry.get('status') or '').strip().lower()
            if status in ('rejected', 'rolled_back'):
                continue
            h = str(entry.get('heard') or '').strip()
            c = str(entry.get('canonical') or '').strip()
            if h and c:
                out.append({'heard': h, 'canonical': c})
        elif isinstance(entry, str):
            h, c = parse_glossary_mapping(entry)
            if h and c:
                out.append({'heard': h, 'canonical': c})
    return out


def percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = max(0, min(len(ordered) - 1, int((pct / 100.0) * len(ordered) + 0.999999) - 1))
    return round(float(ordered[idx]), 1)


def summarize_metrics_dict(raw: dict[str, Any]) -> dict[str, Any]:
    return dict(raw)
