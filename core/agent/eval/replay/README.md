# Glass-Box Voice Flight Recorder (`tina replay --compare A B`)

Deterministic offline A/B replay and ablation harness for TINA's voice pipeline.

Replays captured meeting signal tapes (`captured-signal.jsonl`, `.stt.jsonl`, `.timing.jsonl`) or the open VN–EN Code-Switching Meeting Benchmark (`benchmarks/vn-en-meeting-v1`) without opening Google Meet, Microsoft Teams, or calling external cloud APIs.

## Measured System Metrics

- **VN–EN Code-Switching WER (%)** & **Tech Term Accuracy (%)**
- **False-Wake / 10 min** (echo & ambient wake rejections)
- **Barge-in Latency p50 / p95 (ms)**
- **End-to-End Turn Latency p50 / p95 (ms)** (including VieNeu TTS lock-free drain vs legacy lock)
- **Citation Accuracy (%)** (verbatim quote + SHA-256 fingerprint verification)
- **Private Leak Rate (%)** (hard invariant: `0.0%` under Dual-Channel Firewall)
- **Decision Drift F1 (%)** (cross-platform contradiction Precision / Recall)
- **Off-the-Record Redaction Integrity (%)** (`100.0%` zero-byte retention)

## Measured vs. Modeled Scope

To keep benchmark reporting strictly honest:

- **Executed directly via production modules (`core/agent/shared/*`):**
  - VN–EN ASR Repair gating & validation (`voice_asr_repair`)
  - Hybrid BM25 + Weighted RRF Retrieval (`voice_lexical`) and Evidence Packing (`voice_evidence`)
  - Dual-Channel Firewall source partitioning, Private Whisper generation & leak auditing (`voice_firewall`)
  - Cross-Platform Decision Drift precision/recall/F1 (`decision_drift`)
- **Deterministic offline models / fixture-annotated signals:**
  - Dense-only retrieval baseline ranks by fixture `vector_sim` scores (no live embedding model call)
  - Barge-in, E2E turn, and VieNeu TTS drain latency (`lock_free_drain` vs `legacy_locked`) combine captured stage timings with deterministic turn/queue models
  - Off-the-Record RAM zero-fill mirrors the bot's `OffTheRecordGate` in Python without launching Chromium/Node
  - Unannotated raw bot captures without ground-truth references report `N/A` (`None`) instead of fabricating scores

## Quick Start

```bash
python deploy/compose/bin/tina.py replay --compare baseline sovereign
```
