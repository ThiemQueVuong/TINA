# VN–EN Code-Switching Meeting Benchmark v1 (`vn-en-meeting-v1`)

An open, deterministic, offline benchmark measuring **system-level engineering gains around foundation models** on bilingual Vietnamese–English software & client meetings.

> **Privacy guarantee:** 100% synthetic/acted multi-speaker technical meeting scripts. Zero private customer recordings or credentials.

## What It Measures

Instead of ranking base model cards, `vn-en-meeting-v1` isolates the exact surrounding engineering layers that make a sovereign meeting teammate safe and reliable:

1. **VN–EN Code-Switching WER & Tech Term Accuracy** — measures `voice_asr_repair` + CSRC clock-drift slewing on mixed Vietnamese–English speech (*API v2*, *PostgreSQL*, *latency*, *rollback*, *staging*).
2. **False-Wake / 10 min** — tests diacritic-folded Echo Shield (`isPlaybackEchoText`) against bot TTS loopback bursts and ambient mentions of TINA.
3. **Barge-in & End-to-End Latency (p50/p95)** — compares Smart-Turn + Lock-Free VieNeu TTS drain against Lexical endpointing + legacy global TTS lock.
4. **Citation Accuracy (%) & Private Leak Rate (%)** — tests Hybrid RRF+Rerank vs Vector-only retrieval and runs adversarial external-room client prompts against paired `docs/public/` vs `docs/internal/` documents (`Private Leak Rate` MUST equal `0.0%`).
5. **Off-the-Record Redaction Integrity (%)** — verifies zero audio/transcript/tape retention inside redacted intervals.
6. **Cross-Platform Decision Drift F1 (%)** — evaluates contradiction detection across Google Meet, Microsoft Teams, and Discord while rejecting benign brainstorming/hypothetical questions.

## Files Included

- `manifest.json` — benchmark metadata, sessions, paired `docs/public/` & `docs/internal/` firewall traps, Off-the-Record windows, and cross-platform decision drift probes.
- `tape.captured-signal.jsonl` — synthetic `captured_signal_header` v1 audio frame timestamps, speaker hints, CSRC entries, and clock-drift slewing samples.
- `tape.stt.jsonl` — bilingual VN–EN utterances with raw ASR, CSRC-slewed transcripts, bounded repair candidates, and tech code-switch terms.
- `tape.timing.jsonl` — wake/echo candidates, barge-in cut timings, and end-to-end voice turn stage durations.

## Reproduce in One Command

```bash
python deploy/compose/bin/tina.py replay --compare baseline sovereign
python deploy/compose/bin/tina.py replay --compare no_echo_shield sovereign
python deploy/compose/bin/tina.py replay --compare vector_only sovereign
python deploy/compose/bin/tina.py replay --compare no_firewall sovereign
python deploy/compose/bin/tina.py replay --compare legacy_tts_lock sovereign
```
