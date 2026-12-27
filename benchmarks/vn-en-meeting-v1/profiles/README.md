# Benchmark Replay Profiles

Preset configuration files for `tina replay --compare <A> <B>`:

- `baseline.json` — Unprotected baseline without TINA's surrounding systems.
- `sovereign.json` — Full TINA Sovereign stack (Dual-Channel Firewall, Echo Shield, Smart-Turn, ASR Repair, Hybrid RRF, Verifier, Off-the-Record RAM gate, CSRC slew, lock-free TTS drain).
- `no_echo_shield.json` — Component ablation disabling Echo Shield.
- `vector_only.json` — Component ablation replacing Hybrid RRF+Rerank with vector-only retrieval.
- `no_firewall.json` — Component ablation disabling Dual-Channel Firewall.
- `legacy_tts_lock.json` — Component ablation reverting to legacy global TTS lock.
