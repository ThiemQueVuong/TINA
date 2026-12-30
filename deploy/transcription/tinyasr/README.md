# deploy/transcription/tinyasr — CPU-only True-Streaming ASR Worker

Dedicated CPU-only streaming speech-to-text worker powered by [TinyASR](https://github.com/dkaraush/tinyasr)
(Apache-2.0, quantized INT4 Zipformer in Rust with zero crate dependencies) and official bilingual
models from [`TelegramMessenger/TinyASR`](https://huggingface.co/TelegramMessenger/TinyASR)
(Apache-2.0).

This worker runs alongside `deploy/transcription/viegem/` — VieGem remains completely intact and
selectable independently.

## Model Bundle (~73 MiB compressed)

Pinned by SHA-256 in [`model-assets.json`](model-assets.json):

| Asset | Purpose | Compressed |
|---|---|---|
| `models/vi.tzf.gz` | Vietnamese INT4 Zipformer + EOU head | 35.1 MiB |
| `models/en-ru-uk.tzf.gz` | English (+ RU/UK) INT4 Zipformer + EOU head | 31.9 MiB |
| `models/silero_vad.onnx.gz` | Built-in Silero VAD | 1.9 MiB |
| `models/tinylid.bin.gz` | Spoken language identification (`vi`/`en` auto-routing) | 3.7 MiB |
| `models/tinypar.tpar.gz` | Full-context paragraph/punctuation formatter | 715 KB |

## Protocol

- **True Streaming WebSocket (`WS /v1/audio/stream`, `tinyasr-ws-v1`)**
  - Authenticated via `Authorization: Bearer <TINA_TINYASR_TOKEN>` (constant-time comparison).
  - Multiplexes concurrent per-speaker turns (`ch-<channel>:<turn>` / `csrc-<csrc>:<turn>`) over a
    single WebSocket connection per meeting bot.
  - Binary audio frames: `[version=1:u8][flags:u8 (0=pcm16le, 1=f32le)][ts_ms:u64le][sid_len:u8][stream_id:utf8][pcm]`.
  - Server events: `ready`, `partial`, `commit`, `eou`, `final` (full-context beam=4 second pass), `discarded`, `error`.
  - `{"type":"discard","stream":"*"}` immediately zeroes in-memory audio buffers and frees sessions
    without emitting transcripts (Off-the-Record compliance).
- **OpenAI-Compatible HTTP Fallback (`POST /v1/audio/transcriptions`)**
  - Uses `tinyasr_file_*` full-context pass with word timestamps for mic dictation (`/api/stt`),
    startup health probes, and transcript refinement.
- **Discovery & Lifecycle**
  - `GET /capabilities` advertises `"streaming": true`, `"streaming_protocol": "tinyasr-ws-v1"`,
    `"streaming_path": "/v1/audio/stream"`, `"word_timestamps": true`.
  - `GET /health`, `GET /status`, `GET /v1/models`, `POST /warmup`, `POST /custom-words`, `POST /internal/drain`.

## Running

```bash
# 1. Install pinned model assets into deploy/transcription/models/tinyasr/
python3 deploy/transcription/tinyasr/install-models.py

# 2. Or run via Docker Compose profile `tinyasr`
docker compose --profile tinyasr up -d tinyasr
```

## Tests

```bash
python3 -m pytest deploy/transcription/tinyasr/test_tinyasr.py
```
