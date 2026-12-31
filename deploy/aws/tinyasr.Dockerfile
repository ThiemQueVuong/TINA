# syntax=docker/dockerfile:1.7
# Self-contained ARM64/AMD64 model-baked TinyASR streaming worker for AWS ECS Fargate.
# Builds libtinyasr.so from pinned Apache-2.0 source and bakes SHA-256 verified models (~77 MB).
FROM rust:1-slim-bookworm AS builder

ARG TINYASR_REPO=https://github.com/dkaraush/tinyasr.git
ARG TINYASR_COMMIT=c2e03f26442ab2e4b9e14c3919a85eede2f86d84

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates python3 binutils \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
RUN git init . \
    && git remote add origin "${TINYASR_REPO}" \
    && git sparse-checkout init --cone \
    && git sparse-checkout set src include \
    && git fetch --depth 1 --filter=blob:none origin "${TINYASR_COMMIT}" \
    && git checkout --detach FETCH_HEAD

RUN python3 -c "from pathlib import Path; p = Path('Cargo.toml'); s = p.read_text(); assert 'crate-type = [\"rlib\", \"staticlib\"]' in s; p.write_text(s.replace('crate-type = [\"rlib\", \"staticlib\"]', 'crate-type = [\"rlib\", \"staticlib\", \"cdylib\"]', 1))"

RUN cargo build --release --features c-api \
    && test -f target/release/libtinyasr.so \
    && nm -D --defined-only target/release/libtinyasr.so | grep -q ' tinyasr_load_file$' \
    && nm -D --defined-only target/release/libtinyasr.so | grep -q ' tinyasr_session_push$' \
    && nm -D --defined-only target/release/libtinyasr.so | grep -q ' tinylid_detect$'

FROM python:3.12-slim-bookworm

ENV PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    TINA_TINYASR_LIB=/usr/local/lib/libtinyasr.so \
    TINA_TINYASR_MODEL_DIR=/app/models/tinyasr

WORKDIR /app/tinyasr

RUN apt-get update \
    && apt-get install -y --no-install-recommends libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /src/target/release/libtinyasr.so /usr/local/lib/libtinyasr.so

COPY deploy/transcription/tinyasr/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY deploy/transcription/asr_audio.py \
     deploy/transcription/asr_telemetry.py /app/
COPY deploy/transcription/tinyasr/binding.py \
     deploy/transcription/tinyasr/engine.py \
     deploy/transcription/tinyasr/server.py \
     deploy/transcription/tinyasr/install-models.py \
     deploy/transcription/tinyasr/model-assets.json \
     deploy/transcription/tinyasr/custom_words.txt ./

# Bake pinned SHA-256 verified models into the image so ECS Fargate tasks start offline.
RUN python /app/tinyasr/install-models.py --directory /app/models/tinyasr

EXPOSE 8000
CMD ["python", "server.py"]
