/**
 * True-streaming WebSocket client for TinyASR (`tinyasr-ws-v1`), supporting both:
 *   - `bridge` mode: LiveKit audio bridge proxy (`ws://<bridge>/audio/{mid}/{session}/tinyasr`,
 *     subprotocols `['tina-audio-v1', 'cap.<token>']`), and
 *   - `direct` mode: TinyASR worker (`ws://<tinyasr>/v1/audio/stream`,
 *     subprotocols `['tinyasr-ws-v1', 'bearer.<token>']`).
 *
 * Audio frames are sent as compact binary PCM16LE frames (zero base64 overhead, zero HTTP windowing).
 * Off-the-Record calls `discard()` which immediately zeroes/drops queued buffers and transmits
 * `{"type":"discard","stream":"*"}` so remote sessions are scrubbed without running `finish()`.
 */
import type { LiveAsrEvent, LiveAsrStream } from '@tina/gmeet-pipeline';
import { encodePcm16 } from '@tina/transcribe-whisper';
import { createHash } from 'node:crypto';
import type { Invocation } from './config.js';

export type TinyAsrConnectionMode = 'bridge' | 'direct';

export interface StreamingCapabilityProbeResult {
  streaming: boolean;
  mode?: TinyAsrConnectionMode;
  wsUrl?: string;
  token?: string;
  languages?: string[];
}

const FRAME_VERSION = 1;
const FLAG_PCM16 = 0;
const HEADER_FIXED_BYTES = 11; // version(1) + flags(1) + ts_ms(8) + sid_len(1)
const MAX_QUEUED_FRAMES = 128;
const MAX_QUEUED_BYTES = 512 * 1024;
const MAX_WS_BUFFERED_BYTES = 512 * 1024;
const CONNECT_TIMEOUT_MS = 4000;
const CLOSE_TURN_TIMEOUT_MS = 4000;

export function encodeTinyAsrAudioFrame(streamId: string, pcm: Float32Array, captureMs: number): Uint8Array {
  const sidBytes = Buffer.from(streamId, 'utf8');
  if (sidBytes.length < 1 || sidBytes.length > 128) {
    throw new RangeError('TinyASR stream id must be 1..128 UTF-8 bytes');
  }
  const pcmBuf = encodePcm16(pcm);
  const frame = Buffer.allocUnsafe(HEADER_FIXED_BYTES + sidBytes.length + pcmBuf.length);
  frame[0] = FRAME_VERSION;
  frame[1] = FLAG_PCM16;
  const safeTs = Number.isFinite(captureMs) && captureMs > 0 ? BigInt(Math.round(captureMs)) : 0n;
  frame.writeBigUInt64LE(safeTs, 2);
  frame[10] = sidBytes.length;
  sidBytes.copy(frame, HEADER_FIXED_BYTES);
  pcmBuf.copy(frame, HEADER_FIXED_BYTES + sidBytes.length);
  return frame;
}

function stripTranscriptionBase(rawUrl: string): string {
  return rawUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1\/audio\/transcriptions$/i, '')
    .replace(/\/audio\/transcriptions$/i, '')
    .replace(/\/v1$/i, '');
}

function toWsUrl(baseUrl: string, path: string): string {
  const url = new URL(baseUrl.replace(/\/+$/, '') + (path.startsWith('/') ? path : '/' + path));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export function isTinyAsrModel(model?: string | null): boolean {
  const normalized = (model || '').trim();
  return /^tinyasr$/i.test(normalized) || /^TelegramMessenger\/TinyASR$/i.test(normalized);
}

/**
 * Probe GET /capabilities on either the LiveKit audio bridge or the direct STT service.
 * When `inv.transcriptionModel` explicitly names TinyASR, streaming activates deterministically
 * without a pre-admission `/capabilities` round-trip (avoiding LiveKit `/permit` HTTP 503 while
 * the meeting is still `joining`; the WebSocket itself connects lazily after admission).
 * Fail-safe: any error, 404, or `streaming !== true` (e.g. non-streaming STT) cleanly returns `{ streaming: false }`
 * so the bot falls back to the existing windowed transcription pipeline unchanged.
 */
export async function probeStreamingCapabilities(
  inv: Pick<Invocation, 'transcribeEnabled' | 'transcriptionServiceUrl' | 'transcriptionServiceToken' | 'transcriptionModel'>,
  env: Record<string, string | undefined>,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<StreamingCapabilityProbeResult> {
  if (inv.transcribeEnabled === false) return { streaming: false };
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 3000;

  const bridgeUrl = (env.TINA_AUDIO_BRIDGE_URL || '').trim().replace(/\/+$/, '');
  const bridgeToken = (env.TINA_AUDIO_BRIDGE_TOKEN || '').trim();
  const mode: TinyAsrConnectionMode | null =
    bridgeUrl && bridgeToken ? 'bridge' : inv.transcriptionServiceUrl ? 'direct' : null;
  if (!mode) return { streaming: false };

  const base = mode === 'bridge' ? bridgeUrl : stripTranscriptionBase(inv.transcriptionServiceUrl!);
  const token = mode === 'bridge' ? bridgeToken : (inv.transcriptionServiceToken || '').trim();
  if (isTinyAsrModel(inv.transcriptionModel)) {
    try {
      const wsUrl = toWsUrl(base, mode === 'bridge' ? '/tinyasr' : '/v1/audio/stream');
      return { streaming: true, mode, wsUrl, token };
    } catch {
      return { streaming: false };
    }
  }
  let capUrl: string;
  try {
    const parsed = new URL(base + '/capabilities');
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { streaming: false };
    capUrl = parsed.toString();
  } catch {
    return { streaming: false };
  }

  try {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetchImpl(capUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { streaming: false };
    const body = (await res.json().catch(() => null)) as {
      streaming?: unknown;
      streaming_protocol?: unknown;
      streaming_path?: unknown;
      languages?: unknown;
    } | null;
    if (!body || body.streaming !== true || body.streaming_protocol !== 'tinyasr-ws-v1') {
      return { streaming: false };
    }
    const rawPath =
      typeof body.streaming_path === 'string' && body.streaming_path.startsWith('/')
        ? body.streaming_path
        : mode === 'bridge'
          ? '/tinyasr'
          : '/v1/audio/stream';
    const wsUrl = toWsUrl(base, rawPath);
    const languages = Array.isArray(body.languages)
      ? body.languages.filter((x): x is string => typeof x === 'string')
      : undefined;
    return { streaming: true, mode, wsUrl, token, languages };
  } catch {
    return { streaming: false };
  }
}

export function asrScopeFromMeetingToken(token?: string): string | undefined {
  if (!token) return undefined;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { user_id?: unknown };
    const uid = payload?.user_id;
    if (typeof uid !== 'number' && typeof uid !== 'string') return undefined;
    const subject = String(uid).trim();
    if (!subject) return undefined;
    return `u-${createHash('sha256').update(subject, 'utf8').digest('hex').slice(0, 16)}`;
  } catch {
    return undefined;
  }
}

export interface TinyAsrStreamClientOptions {
  url: string;
  token: string;
  mode: TinyAsrConnectionMode;
  language?: string;
  scope?: string;
  log?: (event: string) => void;
  webSocketFactory?: (url: string, protocols: string[]) => WebSocket;
  closeTurnTimeoutMs?: number;
}

export class TinyAsrStreamClient implements LiveAsrStream {
  private socket?: WebSocket;
  private ready = false;
  private closed = false;
  private retryAt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private queued: Array<string | Uint8Array> = [];
  private queuedBytes = 0;
  private readonly handlers = new Set<(event: LiveAsrEvent) => void>();
  private readonly endWaiters = new Map<string, Array<() => void>>();
  private readonly activeStreamsOnSocket = new Set<string>();
  private readonly closingStreamsOnSocket = new Set<string>();
  private readonly reported = new Set<string>();
  private readonly log: (event: string) => void;
  private readonly wsFactory: (url: string, protocols: string[]) => WebSocket;
  private readonly closeTurnTimeoutMs: number;
  private readonly language: string;
  private readonly scope?: string;

  constructor(private readonly opts: TinyAsrStreamClientOptions) {
    this.log = opts.log ?? ((event) => console.log(JSON.stringify({ type: 'tinyasr_stream', event, at_ms: Date.now() })));
    this.wsFactory = opts.webSocketFactory ?? ((url, protocols) => new WebSocket(url, protocols));
    this.closeTurnTimeoutMs = opts.closeTurnTimeoutMs ?? CLOSE_TURN_TIMEOUT_MS;
    this.language = (opts.language || 'auto').trim() || 'auto';
    this.scope = opts.scope?.trim() || undefined;
  }

  private report(event: string): void {
    if (!this.reported.has(event)) {
      this.reported.add(event);
      this.log(event);
    }
  }

  private clearQueue(): void {
    for (const item of this.queued) {
      if (item instanceof Uint8Array) item.fill(0);
    }
    this.queued = [];
    this.queuedBytes = 0;
  }

  private resolveEndWaiters(streamId?: string): void {
    if (streamId === undefined) {
      for (const list of this.endWaiters.values()) {
        for (const done of list) done();
      }
      this.endWaiters.clear();
      return;
    }
    const list = this.endWaiters.get(streamId);
    if (!list) return;
    this.endWaiters.delete(streamId);
    for (const done of list) done();
  }

  private emit(ev: LiveAsrEvent): void {
    for (const handler of this.handlers) {
      try {
        handler(ev);
      } catch {
        /* listener errors never break stream transport */
      }
    }
  }

  private fail(allowBackoff = true, faultCode?: string, status?: number): void {
    const socket = this.socket;
    this.socket = undefined;
    this.ready = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.clearQueue();
    const droppedStreams = [...this.activeStreamsOnSocket];
    this.activeStreamsOnSocket.clear();
    this.closingStreamsOnSocket.clear();
    this.resolveEndWaiters();
    this.retryAt = allowBackoff ? Date.now() + 1000 : 0;
    try {
      socket?.close();
    } catch {
      /* ignore close errors */
    }
    if (!this.closed) {
      // Promote any active turn immediately on socket drop so continued speech opens a fresh turn
      // on the reconnected socket instead of overwriting pre-drop drafts under the old stream id.
      for (const stream of droppedStreams) {
        this.emit({
          type: 'final',
          stream,
          text: '',
          origin_ms: 0,
          end_ms: 0,
          unknown_stream: true,
        });
      }
      if (faultCode) {
        this.emit({
          type: 'error',
          code: faultCode,
          detail: `TinyASR stream ${faultCode}`,
          ...(status !== undefined ? { status } : {}),
        });
      }
    }
  }

  private connect(): void {
    if (this.socket || this.closed || Date.now() < this.retryAt) return;
    try {
      const protocols =
        this.opts.mode === 'bridge'
          ? ['tina-audio-v1', `cap.${this.opts.token}`]
          : this.opts.token
            ? ['tinyasr-ws-v1', `bearer.${this.opts.token}`]
            : ['tinyasr-ws-v1'];
      const socket = this.wsFactory(this.opts.url, protocols);
      this.socket = socket;
      this.ready = false;
      this.timer = setTimeout(() => {
        if (this.socket === socket) {
          this.report('connect_timeout');
          this.fail(true, 'connect_timeout');
        }
      }, CONNECT_TIMEOUT_MS);
      this.timer.unref?.();

      const onDrop = (ev?: Event) => {
        if (this.socket === socket) {
          const rawCode = (ev as unknown as { code?: unknown } | undefined)?.code;
          const closeCode = typeof rawCode === 'number' ? rawCode : undefined;
          const status = closeCode === 1008 ? 409 : undefined;
          this.report('connection_failed');
          this.fail(true, 'connection_failed', status);
        }
      };
      socket.addEventListener('error', onDrop);
      socket.addEventListener('close', onDrop);
      socket.addEventListener('message', (message) => {
        if (this.socket !== socket) return;
        try {
          if (typeof message.data !== 'string' || message.data.length > 512_000) throw new Error('oversized event');
          const value = JSON.parse(message.data) as Record<string, unknown>;
          const type = value.type;
          if (type === 'ready') {
            clearTimeout(this.timer);
            this.timer = undefined;
            this.ready = true;
            if ((this.language && this.language !== 'auto') || this.scope) {
              const cfg: Record<string, unknown> = { type: 'config' };
              if (this.language && this.language !== 'auto') cfg.language = this.language;
              if (this.scope) cfg.scope = this.scope;
              socket.send(JSON.stringify(cfg));
            }
            for (const item of this.queued) socket.send(item);
            this.queued = [];
            this.queuedBytes = 0;
            this.reported.clear();
            this.report('ready');
            return;
          }
          if (type === 'partial' || type === 'commit' || type === 'eou' || type === 'final' || type === 'error') {
            const ev = value as unknown as LiveAsrEvent;
            if (ev.type === 'final') {
              this.activeStreamsOnSocket.delete(ev.stream);
              this.closingStreamsOnSocket.delete(ev.stream);
            }
            this.emit(ev);
            if (ev.type === 'final') {
              this.resolveEndWaiters(ev.stream);
            } else if (ev.type === 'error' && ev.stream) {
              this.resolveEndWaiters(ev.stream);
            }
          }
        } catch {
          onDrop();
        }
      });
    } catch {
      this.report('connection_failed');
      this.fail(true, 'connection_failed');
    }
  }

  private enqueueOrSend(payload: string | Uint8Array): boolean {
    if (this.closed) return false;
    this.connect();
    if (!this.socket) return false;
    const size = typeof payload === 'string' ? Buffer.byteLength(payload, 'utf8') : payload.byteLength;
    if (
      this.queued.length >= MAX_QUEUED_FRAMES ||
      this.queuedBytes + size > MAX_QUEUED_BYTES ||
      (this.socket.bufferedAmount ?? 0) > MAX_WS_BUFFERED_BYTES
    ) {
      this.report('backpressure');
      this.fail(true, 'backpressure');
      return false;
    }
    if (!this.ready) {
      this.queued.push(payload);
      this.queuedBytes += size;
      return true;
    }
    try {
      this.socket.send(payload);
      return true;
    } catch {
      this.fail(true, 'connection_failed');
      return false;
    }
  }

  startTurn(turn: string, originMs: number, language?: string): void {
    if (this.closed || !turn) return;
    const payload: Record<string, unknown> = {
      type: 'start',
      stream: turn,
      origin_ms: Math.round(originMs),
      language: language || this.language,
    };
    if (this.scope) payload.scope = this.scope;
    if (this.enqueueOrSend(JSON.stringify(payload))) {
      this.activeStreamsOnSocket.add(turn);
    }
  }

  feed(turn: string, pcm: Float32Array, captureMs: number): void {
    if (this.closed || !pcm.length || pcm.length > 80_000 || !Number.isFinite(captureMs)) return;
    for (let i = 0; i < pcm.length; i++) {
      if (!Number.isFinite(pcm[i])) return;
    }
    const frame = encodeTinyAsrAudioFrame(turn, pcm, captureMs);
    if (this.enqueueOrSend(frame)) {
      this.activeStreamsOnSocket.add(turn);
    }
  }

  closeTurn(turn: string): Promise<void> {
    if (this.closed || !turn) return Promise.resolve();
    // Never dial a fresh socket to send `end` for a turn that belongs to a dropped socket —
    // let the pipeline immediately promote its last streamed draft instead of retracting it.
    if (!this.socket || !this.activeStreamsOnSocket.has(turn)) {
      this.activeStreamsOnSocket.delete(turn);
      this.closingStreamsOnSocket.delete(turn);
      this.emit({
        type: 'final',
        stream: turn,
        text: '',
        origin_ms: 0,
        end_ms: 0,
        unknown_stream: true,
      });
      return Promise.resolve();
    }
    // Keep `turn` in activeStreamsOnSocket until `final` or `fail()` so a socket drop during the
    // end→final RTT still emits unknown_stream immediately instead of stalling 4s on timeout.
    if (!this.closingStreamsOnSocket.has(turn)) {
      this.closingStreamsOnSocket.add(turn);
      const sent = this.enqueueOrSend(JSON.stringify({ type: 'end', stream: turn }));
      if (!sent) {
        if (this.activeStreamsOnSocket.delete(turn)) {
          this.closingStreamsOnSocket.delete(turn);
          this.emit({
            type: 'final',
            stream: turn,
            text: '',
            origin_ms: 0,
            end_ms: 0,
            unknown_stream: true,
          });
        }
        return Promise.resolve();
      }
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const list = this.endWaiters.get(turn);
        if (list) {
          const next = list.filter((fn) => fn !== done);
          if (next.length) this.endWaiters.set(turn, next);
          else this.endWaiters.delete(turn);
        }
        resolve();
      }, this.closeTurnTimeoutMs);
      timer.unref?.();
      const existing = this.endWaiters.get(turn);
      if (existing) existing.push(done);
      else this.endWaiters.set(turn, [done]);
    });
  }

  onEvent(handler: (event: LiveAsrEvent) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  /** Off-the-Record / abort: zero queued audio, instruct remote worker to discard, reset without backoff. */
  discard(): void {
    this.clearQueue();
    this.activeStreamsOnSocket.clear();
    this.closingStreamsOnSocket.clear();
    this.resolveEndWaiters();
    if (this.socket && this.ready) {
      try {
        this.socket.send(JSON.stringify({ type: 'discard', stream: '*' }));
      } catch {
        this.fail(false);
        return;
      }
      return;
    }
    this.fail(false);
  }

  close(): void {
    this.closed = true;
    this.fail(false);
    this.handlers.clear();
  }
}
