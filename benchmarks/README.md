# TINA Benchmarks

Open, Apache-2.0, synthetic/acted evaluation suites for measuring **system-level** meeting AI engineering rather than model cards.

## Available Benchmarks

- [`vn-en-meeting-v1/`](vn-en-meeting-v1/README.md) — First open Vietnamese–English Code-Switching meeting benchmark covering:
  - Clock-drift slewing & CSRC speaker attribution
  - Diacritic-folded Echo Shield & Wake/VAD gating
  - Bounded VN–EN Post-ASR Repair
  - Hybrid RRF + Rerank vs Vector-only retrieval & Citation Verification
  - Dual-Channel Public/Private Firewall (`Private Leak Rate = 0%`)
  - Real Off-the-Record RAM-level Redaction Integrity (`100%`)
  - Cross-Platform Decision Drift Detection (Google Meet → Microsoft Teams → Discord)
  - Lock-free VieNeu TTS Playout Drain vs legacy global lock
