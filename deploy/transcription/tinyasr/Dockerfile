# Stage 1: Build native libtinyasr.so (C API v10 + tinylid) from pinned upstream Apache-2.0 source
# Pin both stages to Debian bookworm so glibc versions match identically at runtime.
FROM rust:1-slim-bookworm AS builder

ARG TINYASR_REPO=https://github.com/dkaraush/tinyasr.git
ARG TINYASR_COMMIT=c2e03f26442ab2e4b9e14c3919a85eede2f86d84

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates python3 binutils \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
# Upstream repo stores ~1.36 GB of demo/benchmark binaries; sparse + blobless fetch pulls only ~355 KiB of Rust source.
RUN git init . \
    && git remote add origin "${TINYASR_REPO}" \
    && git sparse-checkout init --cone \
    && git sparse-checkout set src include \
    && git fetch --depth 1 --filter=blob:none origin "${TINYASR_COMMIT}" \
    && git checkout --detach FETCH_HEAD

# Enable cdylib alongside rlib/staticlib so Python ctypes can load libtinyasr.so directly.
RUN python3 -c "from pathlib import Path; p = Path('Cargo.toml'); s = p.read_text(); assert 'crate-type = [\"rlib\", \"staticlib\"]' in s; p.write_text(s.replace('crate-type = [\"rlib\", \"staticlib\"]', 'crate-type = [\"rlib\", \"staticlib\", \"cdylib\"]', 1))"

RUN cargo build --release --features c-api \
    && test -f target/release/libtinyasr.so \
    && nm -D --defined-only target/release/libtinyasr.so | grep -q ' tinyasr_load_file$' \
    && nm -D --defined-only target/release/libtinyasr.so | grep -q ' tinyasr_session_push$' \
    && nm -D --defined-only target/release/libtinyasr.so | grep -q ' tinylid_detect$'

# Stage 2: CPU-only Python runtime (zero PyTorch / zero GPU dependencies, matching Debian bookworm)
FROM python:3.12-slim-bookworm

ENV PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    TINA_TINYASR_LIB=/usr/local/lib/libtinyasr.so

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

EXPOSE 8000
CMD ["python", "server.py"]
