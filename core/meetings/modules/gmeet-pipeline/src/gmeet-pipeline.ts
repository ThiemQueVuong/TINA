/**
 * gmeet-pipeline — Google Meet CHANNEL-routed strategy (overlap-safe).
 *
 *   capture.v1 (audio frames: CHANNEL index + glow NAME bound at the source)
 *        ──►  transcript.v1 (named segments + live drafts)
 *
 * The combination of main's overlap engine + glow naming. Google Meet delivers
 * each active speaker on a SEPARATE channel, so audio is routed by CHANNEL: two
 * speakers talking at once land on separate per-channel streams and are
 * transcribed INDEPENDENTLY — no muddling, onsets intact. The glow names each
 * channel-TURN, bound at the turn's ONSET (a single tile lit, before any overlap)
 * and HELD through the overlap (where per-frame glow would be ambiguous → UNKNOWN).
 *
 * Each (channel, turn) is its OWN SpeakerStreamManager stream with a name FIXED at
 * onset (`ch-<n>:<turn>`). A turn ends on a silence gap OR a confident glow-name
 * CHANGE (overlap rotates a channel mid-stream with no gap), opening a fresh turn —
 * so a stream's name never relabels mid-flight — no async flush/relabel race.
 *
 * CONTRACT BOUNDARY: identity is CARRIED (the glow bound it at capture), never
 * derived. No diarizer, no post-hoc window-match.
 */
import {AudioTimelinePool,type TimedAudio,type AudioTimelineEvent} from '@tina/transcribe-buffer';
import { SpeakerStreamManager, type SpeakerStreamManagerConfig, type SpeakerStreamDiagnostic } from './speaker-streams.js';
import { continuityPrompt, type TranscriptionResult, type TranscriptionTiming } from '@tina/transcribe-whisper';
import { isHallucination } from './hallucination-filter.js';
import type { TimestampedWord, TranscriptSegment, TranscriptSink } from './contracts/transcript-v1.js';

let nextTimelineSession=0;

export interface LiveAsrWord {
  word: string;
  start: number;
  end: number;
  start_ms: number;
  end_ms: number;
}

export type LiveAsrEvent =
  | {
      type: 'partial';
      stream: string;
      language?: string;
      text: string;
      committed_text?: string;
      open_text?: string;
      words?: LiveAsrWord[];
      committed_count?: number;
      origin_ms: number;
      end_ms: number;
    }
  | {
      type: 'commit';
      stream: string;
      language?: string;
      delta_text?: string;
      delta_words?: LiveAsrWord[];
      text: string;
      words?: LiveAsrWord[];
      origin_ms: number;
      end_ms: number;
    }
  | {
      type: 'eou';
      stream: string;
      language?: string;
      at: number;
      at_ms: number;
      p: number;
    }
  | {
      type: 'final';
      stream: string;
      language?: string;
      text: string;
      words?: LiveAsrWord[];
      origin_ms: number;
      end_ms: number;
      replaced?: boolean;
      unknown_stream?: boolean;
    }
  | {
      type: 'error';
      stream?: string;
      code?: string;
      detail?: string;
      status?: number;
    };

export interface LiveAsrStream {
  startTurn?(turn: string, originMs: number, language?: string): void;
  feed(turn: string, pcm: Float32Array, captureMs: number): void;
  closeTurn(turn: string): Promise<void> | void;
  onEvent(handler: (event: LiveAsrEvent) => void): () => void;
  discard(): void;
  close(): void;
}

export interface VoiceHypothesis {
  channel: number; speakerKey: string; participant?: string | null;
  startMs: number; endMs: number; text: string; final: boolean;
  segments?: Array<{ text: string; startMs: number; endMs: number }>;
  asrStartedAtMs?: number; asrCompletedAtMs?: number;
  speechStartMs?: number;
}

export interface GmeetPipelineOptions {
  /** True incremental streaming ASR backend (e.g. TinyASR). When supplied, audio frames stream
   *  directly per speaker turn and bypass SpeakerStreamManager HTTP audio windowing entirely. */
  liveStream?: LiveAsrStream;
  /** Continuous STT input; window policy and canonical confirmation remain in this lane. */
  onStreamAudio?:(turn:string,pcm:Float32Array,captureMs:number)=>void;
  onStreamClosed?:(turn:string)=>void;
  onAsrDiagnostic?: (event: AsrDiagnostic) => void;
  onHypothesis?: (value: VoiceHypothesis) => void;
  /** Optional content-free decision trace for latency diagnosis; never changes confirmation policy. */
  onDiagnostic?: (event: SpeakerStreamDiagnostic) => void;
  timeline?:AudioTimelinePool;
  sessionId?:string;
  onAudioFrame?:(frame:TimedAudio)=>void;
  onTimelineEvent?:(event:AudioTimelineEvent)=>void;
  /** One Whisper round-trip (stt.v1). language is baked into the closure by the host. */
  transcribe?: (pcm: Float32Array, prompt?: string, timing?: TranscriptionTiming) => Promise<TranscriptionResult>;
  /** Where transcript.v1 segments + drafts land (consumer = collector/rendering). */
  sink: TranscriptSink;
  /** Label for a turn whose onset had no single confident glow. Default 'Speaker'. */
  unknownLabel?: string;
  /** SpeakerStreamManager tuning (turn gating / confirmation). */
  config?: SpeakerStreamManagerConfig;
  /** Silence gap (ms) on a channel that ends its turn (→ re-bind on the next onset). Default 1000. */
  onsetGapMs?: number;
  /** Preempt a stale in-flight periodic draft when VAD fires a voice endpoint covering newer tail audio. Default true. */
  preemptOnEndpoint?: boolean;
  /** Soft-split continuous liveStream monologues once duration reaches this threshold (ms) at an
   *  EOU or sentence-ending commit, so confirmed segments stream steadily to DB & copilot-notes.
   *  Default 18000; 0 disables soft-splitting. */
  liveSoftSplitMs?: number;
  /** Surface a transcribe FAILURE (P18: fail loud + attributable). The pipeline still
   *  degrades gracefully (empty turn) so it doesn't wedge, but it reports the fault here
   *  so the host can make it observable (a /ws health frame, telemetry, lifecycle) instead
   *  of a silent "no transcript". Receives the thrown value (e.g. a TranscriptionError). */
  onError?: (fault: unknown) => void;
}

export interface AsrDiagnostic {
  channel: number; request: number; stage: 'started' | 'completed' | 'failed' | 'cancelled'; at_ms: number;
  capture_age_ms?: number; roundtrip_ms?: number; queue_ms?: number;
}

export interface GmeetPipeline {
  /** One capture.v1 frame: CHANNEL index + glow NAME (undefined ⇒ no single glow now). */
  feedAudio(channel: number, glowName: string | undefined, pcm: Float32Array, tsMs: number, participantId?:string|null,startSample?:number):void;
  /** null cancels a pending endpoint when VAD reports resumed speech. */
  requestEndpoint(channel: number, endMs: number | null): void;
  /** Zero and discard all buffered PCM and abort in-flight ASR without flushing (Off-the-Record). */
  discardBuffers?(): void;
  flush(): Promise<void>;
  dispose(): Promise<void>;
}

export function createGmeetPipeline(opts: GmeetPipelineOptions): GmeetPipeline {
  const UNKNOWN = opts.unknownLabel ?? 'Speaker';
  const ONSET_GAP = opts.onsetGapMs ?? 1000;
  const PREEMPT_ON_ENDPOINT = opts.preemptOnEndpoint ?? true;
  const liveStream = opts.liveStream;
  const timeline=opts.timeline ?? new AudioTimelinePool(32,(opts.config?.sampleRate ?? 16000)*30,opts.config?.sampleRate ?? 16000);
  const session=opts.sessionId ?? `gmeet-${++nextTimelineSession}`;
  const mgr = new SpeakerStreamManager({maxRetainedDuration:30,...opts.config,callbackStampedFrames:opts.config?.callbackStampedFrames ?? true});
  mgr.onDiagnostic=opts.onDiagnostic ?? null;
  mgr.onLimit=(limit)=>opts.onError?.({source:'buffer',kind:'source-limit',detail:`ASR active turn limit ${limit} reached`});
  mgr.onOverflow=(samples)=>opts.onError?.({source:'buffer',kind:'overflow',detail:`${samples} samples left the live ASR window; use archived audio for recovery`});
  const inflight = new Map<Promise<void>, string>();
  const activeInflight = new Map<string, { requestSeq: number | undefined; abort: AbortController; cancel: () => void; promise: Promise<void> }>();
  const closing=new Set<string>();
  const liveClosing = new Set<Promise<void>>();
  const sourceChannels = new Map<string, number>();
  const endpoints = new Map<string, number>();
  const lastHypotheses = new Map<string, VoiceHypothesis>();
  const liveTurns = new Map<string, {
    channel: number;
    name: string;
    onsetMs: number;
    segmentId: string;
    lastText: string;
    lastEndMs: number;
    lastLang?: string;
    lastWords: TimestampedWord[];
    eouEmitted: boolean;
    finalEmitted: boolean;
    endpointMs?: number;
  }>();
  const liveFinalWaiters = new Map<string, Array<() => void>>();
  const liveIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const liveSoftSplitChannels = new Set<number>();
  const LIVE_IDLE_CLOSE_MS = Math.max(ONSET_GAP, 1500);
  const LIVE_SOFT_SPLIT_MS = Math.max(0, opts.liveSoftSplitMs ?? 18_000);
  const LIVE_HARD_SPLIT_MS = LIVE_SOFT_SPLIT_MS > 0 ? Math.max(LIVE_SOFT_SPLIT_MS * 2.5, 45_000) : 0;
  const LIVE_COMMIT_SPLIT_MAX_AHEAD_MS = 350;
  const endsWithSentencePunct = (text: string): boolean => /[.!?…]["'”’)\]]*$/u.test(text.trim());
  const clearLiveIdleTimer = (key: string) => {
    const timer = liveIdleTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      liveIdleTimers.delete(key);
    }
  };
  const clearAllLiveIdleTimers = () => {
    for (const timer of liveIdleTimers.values()) clearTimeout(timer);
    liveIdleTimers.clear();
  };
  let disposed = false;
  let asrRequest = 0;
  const asrDiagnostic = (event: AsrDiagnostic) => {
    try { opts.onAsrDiagnostic?.(event); } catch { /* Diagnostics never control transcript processing. */ }
  };
  // Per channel: the CURRENT turn's stream key, bound name, last-audio time, turn counter.
  const participants = new Map<string, string | null>();
  const channelTurns = new Map<number, number>();
  const chan = new Map<number, { key: string; name: string; onsetMs: number; lastMs:number;lastSpeechMs:number;turn:number; endpointMs?: number }>();

  const coversEndpoint = (value: VoiceHypothesis, endMs: number) => value.startMs <= endMs && value.endMs >= endMs - 2;
  const observe = (value: VoiceHypothesis) => {
    try { opts.onHypothesis?.(value); } catch { /* voice observers cannot interrupt transcript confirmation */ }
  };

  const toTimestampedWords = (words?: LiveAsrWord[]): TimestampedWord[] => {
    if (!Array.isArray(words) || words.length === 0) return [];
    const out: TimestampedWord[] = [];
    for (const w of words) {
      if (!w || typeof w.word !== 'string' || !w.word.trim()) continue;
      if (!Number.isFinite(w.start_ms) || !Number.isFinite(w.end_ms)) continue;
      out.push({ word: w.word, start: w.start_ms / 1000, end: Math.max(w.start_ms, w.end_ms) / 1000 });
    }
    return out;
  };

  const resolveLiveWaiters = (key: string) => {
    const waiters = liveFinalWaiters.get(key);
    if (!waiters) return;
    liveFinalWaiters.delete(key);
    for (const done of waiters) done();
  };

  // Emit the SEALED transcript.v1 shape (snake_case, segment_id + completed, source
  // in the contract's enum) — the pipeline IS the transcript.v1 producer, so its
  // output conforms to meetings/contracts/transcript.v1 (pinned by the replay golden).
  const segOf = (
    speakerName: string,
    key: string,
    text: string,
    startMs: number,
    endMs: number,
    completed: boolean,
    lang?: string,
    words: TimestampedWord[] = [],
  ): TranscriptSegment => {
    const named = speakerName !== UNKNOWN;
    return {
      segment_id: `${key}:${Math.round(startMs)}`,
      speaker: speakerName, speaker_key: key, ...(typeof participants.get(key) === "string" ? {participant_id: participants.get(key) as string} : {}), text,
      start: startMs / 1000, end: endMs / 1000, completed, words,
      language: lang ?? null,
      source: named ? 'glow-bound' : 'provisional-cluster-id',
      confidence: named ? 1 : 0,
    };
  };

  // The window's language off the stt.v1 result: the per-call detection in auto mode, or the
  // invocation-forced code (baked into the transcribe closure, echoed back by the service).
  // 'unknown' is the client's no-detection sentinel, not an ISO code — NULL stays honest.
  const langOf = (l: string | undefined): string | undefined =>
    l && l !== 'unknown' ? l : undefined;

  const unsubscribeLive = liveStream?.onEvent((ev) => {
    if (ev.type === 'error') {
      if (ev.code === 'turn_limit') {
        if (ev.stream) resolveLiveWaiters(ev.stream);
        return;
      }
      opts.onError?.({
        source: 'stt',
        kind: ev.code || 'streaming_error',
        detail: ev.detail || ev.code || 'TinyASR streaming error',
        ...(ev.status !== undefined ? { status: ev.status } : {}),
        ...(ev.stream ? { stream: ev.stream } : {}),
      });
      if (ev.stream) resolveLiveWaiters(ev.stream);
      return;
    }
    const turn = liveTurns.get(ev.stream);
    if (!turn) {
      if (ev.type === 'final') resolveLiveWaiters(ev.stream);
      return;
    }
    const nowMs = Date.now();
    const lang = langOf(ev.language) ?? turn.lastLang;
    if (ev.type === 'partial' || ev.type === 'commit') {
      const text = (ev.text || '').trim();
      if (!text || isHallucination(text)) return;
      const words = toTimestampedWords(ev.words);
      const endMs = Math.max(turn.onsetMs + 1, ev.end_ms || (words.length ? words[words.length - 1].end * 1000 : turn.onsetMs));
      turn.lastText = text;
      turn.lastEndMs = endMs;
      turn.lastLang = lang;
      if (words.length) turn.lastWords = words;
      opts.sink.draft?.({
        ...segOf(turn.name, ev.stream, text, turn.onsetMs, endMs, false, lang, turn.lastWords),
        segment_id: turn.segmentId,
        confidence: 0,
      });
      const hyp: VoiceHypothesis = {
        channel: turn.channel,
        speakerKey: ev.stream,
        participant: participants.get(ev.stream),
        startMs: turn.onsetMs,
        endMs,
        text,
        final: false,
        asrCompletedAtMs: nowMs,
        speechStartMs: turn.onsetMs,
      };
      lastHypotheses.set(ev.stream, hyp);
      observe(hyp);
      if (
        ev.type === 'commit'
        && LIVE_SOFT_SPLIT_MS > 0
        && endsWithSentencePunct(text)
        && !closing.has(ev.stream)
      ) {
        const curCh = chan.get(turn.channel);
        const durMs = endMs - turn.onsetMs;
        const speechAheadMs = curCh ? curCh.lastSpeechMs - endMs : 0;
        if (
          curCh?.key === ev.stream
          && (
            (durMs >= LIVE_SOFT_SPLIT_MS && speechAheadMs <= LIVE_COMMIT_SPLIT_MAX_AHEAD_MS)
            || (LIVE_HARD_SPLIT_MS > 0 && durMs >= LIVE_HARD_SPLIT_MS)
          )
        ) {
          liveSoftSplitChannels.add(turn.channel);
          chan.delete(turn.channel);
          closeTurn(ev.stream);
        }
      }
      return;
    }
    if (ev.type === 'eou') {
      if (ev.p > 0.5 && turn.lastText.trim()) {
        turn.eouEmitted = true;
        const endMs = Math.max(turn.onsetMs + 1, ev.at_ms || turn.lastEndMs);
        const hyp: VoiceHypothesis = {
          channel: turn.channel,
          speakerKey: ev.stream,
          participant: participants.get(ev.stream),
          startMs: turn.onsetMs,
          endMs,
          text: turn.lastText,
          final: true,
          asrCompletedAtMs: nowMs,
          speechStartMs: turn.onsetMs,
        };
        lastHypotheses.set(ev.stream, hyp);
        observe(hyp);
        if (
          LIVE_SOFT_SPLIT_MS > 0
          && endMs - turn.onsetMs >= LIVE_SOFT_SPLIT_MS
          && !closing.has(ev.stream)
          && chan.get(turn.channel)?.key === ev.stream
        ) {
          liveSoftSplitChannels.add(turn.channel);
          chan.delete(turn.channel);
          closeTurn(ev.stream);
        }
      }
      return;
    }
    if (ev.type === 'final') {
      turn.finalEmitted = true;
      clearLiveIdleTimer(ev.stream);
      if (chan.get(turn.channel)?.key === ev.stream) {
        chan.delete(turn.channel);
      }
      const rawText = (ev.text || '').trim();
      const text = (!rawText && ev.unknown_stream) ? turn.lastText.trim() : rawText;
      const words = toTimestampedWords(ev.words);
      const endMs = Math.max(turn.onsetMs + 1, ev.end_ms || turn.lastEndMs || turn.onsetMs);
      // Only after a definitive server `final` (which finished all audio through endpointMs)
      // may the voice hypothesis cover a trailing VAD silence margin past the last word.
      const hypEndMs = turn.endpointMs !== undefined ? Math.max(endMs, turn.endpointMs) : endMs;
      if (text && !isHallucination(text)) {
        opts.sink.segment({
          ...segOf(turn.name, ev.stream, text, turn.onsetMs, endMs, true, lang, words.length ? words : turn.lastWords),
          segment_id: turn.segmentId,
        });
        if (!turn.eouEmitted || text !== turn.lastText || turn.endpointMs !== undefined) {
          observe({
            channel: turn.channel,
            speakerKey: ev.stream,
            participant: participants.get(ev.stream),
            startMs: turn.onsetMs,
            endMs: hypEndMs,
            text,
            final: true,
            asrCompletedAtMs: nowMs,
            speechStartMs: turn.onsetMs,
          });
        }
      } else if (turn.lastText.trim()) {
        opts.sink.draft?.({
          ...segOf(turn.name, ev.stream, '', turn.onsetMs, turn.onsetMs, false, lang),
          segment_id: turn.segmentId,
          confidence: 0,
        });
      }
      liveTurns.delete(ev.stream);
      participants.delete(ev.stream);
      sourceChannels.delete(ev.stream);
      endpoints.delete(ev.stream);
      lastHypotheses.delete(ev.stream);
      resolveLiveWaiters(ev.stream);
    }
  });

  mgr.onSegmentReady = (speakerId, _name, audio) => {
    const channel = sourceChannels.get(speakerId), request = ++asrRequest, started = Date.now();
    const requestSeq = mgr.getActiveRequestSeq(speakerId);
    const detachedAtStart = requestSeq !== undefined && mgr.isDetachedRequest(speakerId, requestSeq);
    const isDetached = () => detachedAtStart || (requestSeq !== undefined && mgr.isDetachedRequest(speakerId, requestSeq));
    const abort = new AbortController();
    let terminalEmitted = false;
    const emitCancelled = () => {
      if (terminalEmitted || channel === undefined || !opts.transcribe) return;
      terminalEmitted = true;
      asrDiagnostic({ channel, request, stage: 'cancelled', at_ms: Date.now(), roundtrip_ms: Date.now() - started });
    };
    const p = (async () => {
      try {
        const audioStartMs = mgr.getBufferStartMs(speakerId);
        const finalSubmission = mgr.isFinalSubmission(speakerId);
        const audioEndMs = mgr.getSubmittedAudioEndMs(speakerId, audio.length);
        const speechStartMs = channel === undefined ? undefined : chan.get(channel)?.onsetMs;
        if(!opts.transcribe)return;
        if (channel !== undefined) asrDiagnostic({channel, request, stage:'started', at_ms:started,
          capture_age_ms: audioEndMs === undefined ? undefined : Math.max(0, started - audioEndMs)});
        const asrStartedAtMs = Date.now();
        const highPriority = finalSubmission || endpoints.has(speakerId);
        const timing:TranscriptionTiming={
          ...(audioEndMs==null?{}:{capture_ms:Math.max(0,Date.now()-audioEndMs)}),
          ...(opts.onStreamAudio && !detachedAtStart ? {stream:{id:speakerId,start_ms:audioStartMs}} : {}),
          ...(highPriority?{priority:'high'}:{}),
          signal: abort.signal,
        };
        const r = await opts.transcribe(audio, continuityPrompt(mgr.getLastConfirmedText(speakerId), audio, opts.config?.sampleRate ?? 16000),
          Object.keys(timing).length?timing:undefined);
        if (abort.signal.aborted || (requestSeq !== undefined && !mgr.isCurrentRequest(speakerId, requestSeq))) {
          emitCancelled();
          return;
        }
        const asrCompletedAtMs = Date.now();
        terminalEmitted = true;
        if (channel !== undefined) asrDiagnostic({channel, request, stage:'completed', at_ms:asrCompletedAtMs,
          roundtrip_ms: asrCompletedAtMs - started, queue_ms:r?.queue_ms});
        const segs = r?.segments;
        const detachedNow = isDetached();
        if (channel !== undefined && audioEndMs !== undefined && !detachedNow && mgr.isCurrentSubmission(speakerId, requestSeq)) {
          const value: VoiceHypothesis = { channel, speakerKey: speakerId, participant: participants.get(speakerId),
            startMs: audioStartMs, endMs: audioEndMs, text: r?.text || '', final: finalSubmission,
            asrStartedAtMs, asrCompletedAtMs, speechStartMs,
            segments: segs?.map(seg => ({ text: seg.text, startMs: audioStartMs + seg.start * 1000, endMs: audioStartMs + seg.end * 1000 })) };
          const endpoint = endpoints.get(speakerId);
          const current = chan.get(channel);
          if (endpoint !== undefined && current?.key !== speakerId) endpoints.delete(speakerId);
          else if (endpoint !== undefined && coversEndpoint(value, endpoint)) { value.final = true; endpoints.delete(speakerId); }
          lastHypotheses.set(speakerId, value);
          observe(value);
        } else if (!detachedNow) {
          endpoints.delete(speakerId); lastHypotheses.delete(speakerId);
        }
        mgr.handleTranscriptionResult(speakerId, (r?.text || '').trim(), segs?.[segs.length - 1]?.end, segs, langOf(r?.language), requestSeq);
        // A request already in flight may have missed the tail. Submit once ONLY if newer audio
        // exists beyond what was just transcribed; otherwise clear the endpoint to avoid looping
        // when a late/phantom VAD endpoint lies past the buffered speech tail.
        if (!detachedNow && endpoints.has(speakerId)) {
          if (!mgr.hasUnsubmittedAudio(speakerId) || !mgr.requestEarlySubmit(speakerId)) {
            endpoints.delete(speakerId);
          }
        }
      } catch (e) {
        if (abort.signal.aborted || (requestSeq !== undefined && !mgr.isCurrentRequest(speakerId, requestSeq))) {
          emitCancelled();
          return;
        }
        terminalEmitted = true;
        if (channel !== undefined) asrDiagnostic({channel, request, stage:'failed', at_ms:Date.now(), roundtrip_ms:Date.now()-started});
        if (!isDetached()) endpoints.delete(speakerId);
        opts.onError?.(e);                          // P18: report the fault, don't swallow it…
        mgr.handleTranscriptionResult(speakerId, '', undefined, undefined, undefined, requestSeq);   // …but still free the turn (graceful degrade)
      }
    })();
    inflight.set(p, speakerId);
    if (!detachedAtStart) {
      activeInflight.set(speakerId, { requestSeq, abort, cancel: emitCancelled, promise: p });
    }
    void p.finally(() => {
      inflight.delete(p);
      if (activeInflight.get(speakerId)?.promise === p) activeInflight.delete(speakerId);
    });
  };

  mgr.onSegmentConfirmed = (speakerId, speakerName, text, startMs, endMs, _segmentId, lang) => {
    if (!text.trim()) return;
    opts.sink.segment(segOf(speakerName, speakerId, text, startMs, endMs, true, lang));
  };
  mgr.onSegmentPending = (speakerId, speakerName, text, startMs, lang) => {
    opts.sink.draft?.({ ...segOf(speakerName, speakerId, text, startMs, startMs, false, lang), confidence: 0 });
  };

  const settle = async (key?: string) => {
    let pending: Promise<void>[];
    while ((pending = [...inflight].filter(([, id]) => key === undefined || id === key).map(([p]) => p)).length) await Promise.all(pending);
  };
  const waitForLiveFinal = (key: string, timeoutMs = 4000): Promise<void> => {
    if (!liveTurns.has(key)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const list = liveFinalWaiters.get(key);
        if (list) {
          const next = list.filter((fn) => fn !== done);
          if (next.length) liveFinalWaiters.set(key, next);
          else liveFinalWaiters.delete(key);
        }
        const stale = liveTurns.get(key);
        if (stale && !stale.finalEmitted && stale.lastText.trim() && !isHallucination(stale.lastText.trim())) {
          stale.finalEmitted = true;
          opts.sink.segment({
            ...segOf(stale.name, key, stale.lastText, stale.onsetMs, stale.lastEndMs, true, stale.lastLang, stale.lastWords),
            segment_id: stale.segmentId,
          });
        }
        liveTurns.delete(key);
        participants.delete(key);
        sourceChannels.delete(key);
        endpoints.delete(key);
        lastHypotheses.delete(key);
        resolve();
      }, timeoutMs);
      timer.unref?.();
      const existing = liveFinalWaiters.get(key);
      if (existing) existing.push(done);
      else liveFinalWaiters.set(key, [done]);
    });
  };

  const scheduleLiveIdleClose = (channel: number, key: string) => {
    clearLiveIdleTimer(key);
    const timer = setTimeout(() => {
      liveIdleTimers.delete(key);
      if (disposed || closing.has(key)) return;
      const cur = chan.get(channel);
      if (cur?.key === key) {
        chan.delete(channel);
        closeTurn(key);
      }
    }, LIVE_IDLE_CLOSE_MS);
    timer.unref?.();
    liveIdleTimers.set(key, timer);
  };

  // Close a finished turn: final-submit + emit (name is fixed on the key, so the late
  // transcribe can't be mislabeled), then free the stream after it has long settled.
  const closeTurn = (key: string) => {
    clearLiveIdleTimer(key);
    if(closing.has(key))return;
    closing.add(key);
    if (liveStream) {
      const task = (async () => {
        try {
          const waiter = waitForLiveFinal(key);
          await liveStream.closeTurn(key);
          await waiter;
        } catch (e) {
          opts.onError?.(e);
        } finally {
          opts.onStreamClosed?.(key);
          closing.delete(key);
        }
      })();
      liveClosing.add(task);
      void task.finally(() => liveClosing.delete(task));
      return;
    }
    void (async () => {
      await mgr.flushSpeaker(key, true);
      // Bounded windows may need several ASR calls; cleanup must wait for this turn's tail.
      await settle(key);
      mgr.removeSpeaker(key);
      opts.onStreamClosed?.(key);
      participants.delete(key);
      sourceChannels.delete(key);
      endpoints.delete(key); lastHypotheses.delete(key); activeInflight.delete(key);
    })().catch(e => opts.onError?.(e)).finally(()=>closing.delete(key));
  };

  return {
    requestEndpoint(channel, endMs) {
      const st = chan.get(channel);
      if (st && endMs === null) { endpoints.delete(st.key); return; }
      if (liveStream) {
        if (disposed || !st || endMs === null || closing.has(st.key) || !Number.isFinite(endMs) || endMs > Date.now() + 1000
            || endMs < st.onsetMs || endMs > st.lastSpeechMs + Math.max(ONSET_GAP, 1500)
            || (st.endpointMs !== undefined && endMs <= st.endpointMs)) return;
        st.endpointMs = endMs;
        const liveTurn = liveTurns.get(st.key);
        if (!liveTurn) return;
        if (liveTurn.lastText.trim() && liveTurn.lastEndMs >= endMs - 2) {
          // Streamed ASR already covers the VAD endpoint — promote directly without fabricating endMs.
          liveTurn.eouEmitted = true;
          observe({
            channel,
            speakerKey: st.key,
            participant: participants.get(st.key),
            startMs: liveTurn.onsetMs,
            endMs: liveTurn.lastEndMs,
            text: liveTurn.lastText,
            final: true,
            asrCompletedAtMs: Date.now(),
            speechStartMs: liveTurn.onsetMs,
          });
          return;
        }
        // Tail words or short LID-buffered turns have not arrived yet — flush the turn now so
        // TinyASR finalizes the complete utterance immediately instead of stalling or truncating.
        liveTurn.endpointMs = endMs;
        chan.delete(channel);
        closeTurn(st.key);
        return;
      }
      if (disposed || !st || endMs === null || closing.has(st.key) || !Number.isFinite(endMs) || endMs > Date.now() + 1000
          || endMs < st.onsetMs || endMs < mgr.getBufferStartMs(st.key)
          || endMs > st.lastSpeechMs + Math.max(ONSET_GAP, 1500)
          || (st.endpointMs !== undefined && endMs <= st.endpointMs)) return;
      st.endpointMs = endMs;
      const previous = lastHypotheses.get(st.key);
      if (previous && coversEndpoint(previous, endMs)) { observe({ ...previous, final: true }); return; }
      endpoints.set(st.key, endMs);
      const rawInFlight = activeInflight.get(st.key);
      const prevInFlight = rawInFlight && !(rawInFlight.requestSeq !== undefined && mgr.isDetachedRequest(st.key, rawInFlight.requestSeq))
        ? rawInFlight
        : undefined;
      let didPreempt = false;
      const preempted = PREEMPT_ON_ENDPOINT && mgr.preemptForEndpoint(st.key, endMs, () => {
        didPreempt = true;
        if (prevInFlight) {
          prevInFlight.abort.abort();
          prevInFlight.cancel();
          inflight.delete(prevInFlight.promise);
          if (activeInflight.get(st.key) === prevInFlight) activeInflight.delete(st.key);
        }
      });
      if (!preempted && !didPreempt && !prevInFlight) {
        if (!mgr.hasUnsubmittedAudio(st.key) || !mgr.requestEarlySubmit(st.key)) {
          endpoints.delete(st.key);
        }
      }
    },
    feedAudio: (channel,glowName,pcm,tsMs,participantId,startSample) => {
      if (disposed) return;
      let accepted;
      try { accepted=timeline.append({session,source:String(channel),samples:pcm,captureMs:tsMs,startSample}); }
      catch(error) {opts.onError?.({source:'capture',kind:'invalid-frame',detail:String(error)});return;}
      for(const event of accepted.events) {try{opts.onTimelineEvent?.(event);}catch(error){opts.onError?.({source:"archive",kind:"timeline-write-failed",detail:String(error)});}if(event.kind==='source-limit')opts.onError?.({source:'buffer',kind:'source-limit',detail:'Audio source limit reached'});}
      if(!accepted.frame)return;
      try{opts.onAudioFrame?.(accepted.frame);}catch(error){opts.onError?.({source:"archive",kind:"write-failed",detail:String(error)});}
      if(!opts.transcribe && !liveStream)return;
      const frame=accepted.frame;
      const captureMs = frame.sourceCaptureMs;
      const existing=chan.get(channel);
      let energy=0;for(const value of frame.samples)energy+=value*value;
      const voiced=Math.sqrt(energy/frame.samples.length)>=(opts.config?.silenceRmsThreshold ?? .0001);
      if(!voiced){
        liveSoftSplitChannels.delete(channel);
        if(!existing)return;
        const silenceMs=captureMs-existing.lastSpeechMs;
        // Close an idle turn once silence passes the larger of ONSET_GAP and the 1.5s VAD endpoint
        // grace window so a trailing draft finalizes in ~1.5-2s instead of waiting 15s for idle timeout.
        if(silenceMs>Math.max(ONSET_GAP,1500)&&!closing.has(existing.key)){
          chan.delete(channel);
          closeTurn(existing.key);
          return;
        }
        if(silenceMs>300 && !liveStream)return;
      }
      // After a continuous monologue soft-split, skip the 200ms onset rewind so the new turn
      // starts cleanly at frame.startSample without duplicating the previous turn's tail words.
      const fromSoftSplit = !existing && liveSoftSplitChannels.delete(channel);
      const onset=voiced && !fromSoftSplit && (!existing || captureMs-existing.lastSpeechMs>ONSET_GAP);
      let readStart=Math.max(0,frame.startSample-(onset?Math.round(timeline.sampleRate*.2):0),frame.endSample-timeline.capacity);
      let read=timeline.read(session,String(channel),readStart,frame.endSample);
      if(!read.samples && readStart!==frame.startSample){
        readStart=frame.startSample;
        read=timeline.read(session,String(channel),readStart,frame.endSample);
      }
      if(!read.samples||read.captureMs===null)return;
      pcm=read.samples;
      // The archive indexes a fixed sample clock. Live ASR must share VAD's
      // capture clock, including device-clock drift, to finalize the speech tail.
      tsMs = captureMs - (frame.startSample - readStart) / timeline.sampleRate * 1000;
      let st = chan.get(channel);
      // A channel-turn ends on EITHER a silence gap OR a confident glow-name CHANGE.
      // The glow-change case is the one overlap breaks: a channel rotates to a new
      // speaker mid-stream with NO silence gap, so the gap alone would hold the stale
      // name (the Галина→Зоя mislabel). A different single glow IS the rotation signal.
      const gapOnset=voiced && !!st && captureMs-st.lastSpeechMs>ONSET_GAP;
      const identityRotation = voiced && !!st && participantId !== undefined && participants.has(st.key) && participants.get(st.key) !== participantId;
      const glowRotation = voiced && !!st && !!glowName && st.name !== UNKNOWN && glowName !== st.name;
      if (!st || gapOnset || glowRotation || identityRotation) {
        // TURN ONSET / rotation: close the previous turn and open a fresh stream named
        // from the glow lit RIGHT NOW (fixed for the turn — held through overlap below).
        if (st) closeTurn(st.key);
        const turn = (channelTurns.get(channel) ?? 0) + 1;
        channelTurns.set(channel, turn);
        const key = `ch-${channel}:${turn}`;
        if (liveStream) {
          liveTurns.set(key, {
            channel,
            name: glowName || UNKNOWN,
            onsetMs: tsMs,
            segmentId: `${key}:${Math.round(tsMs)}`,
            lastText: '',
            lastEndMs: tsMs,
            lastWords: [],
            eouEmitted: false,
            finalEmitted: false,
          });
          liveStream.startTurn?.(key, tsMs);
        } else if (!mgr.addSpeaker(key, glowName || UNKNOWN)) {
          return;
        }
        sourceChannels.set(key, channel);
        st = { key, name: glowName || UNKNOWN, onsetMs: captureMs, lastMs:tsMs,lastSpeechMs:captureMs,turn };
        chan.set(channel, st);

      } else if (voiced && st.name === UNKNOWN && glowName) {
        // Onset was during overlap (no single glow) → opened UNKNOWN; a confident single
        // glow has now appeared early in the turn → adopt it (upgrade unknown→name only).
        st.name = glowName;
        if (liveStream) {
          const lt = liveTurns.get(st.key);
          if (lt) lt.name = glowName;
        } else {
          mgr.updateSpeakerName(st.key, glowName);
        }
      }
      if (voiced && (participantId === null || (participantId && participantId.length <= 512))) participants.set(st.key, participantId);
      st.lastMs = tsMs;
      if(voiced)st.lastSpeechMs=captureMs+frame.samples.length/timeline.sampleRate*1000;
      if (liveStream) {
        if (voiced) scheduleLiveIdleClose(channel, st.key);
        liveStream.feed(st.key, pcm, tsMs);
        return;
      }
      opts.onStreamAudio?.(st.key,pcm,tsMs);
      mgr.feedAudio(st.key, pcm, tsMs);
    },
    discardBuffers: () => {
      for (const active of activeInflight.values()) {
        active.abort.abort();
        active.cancel();
      }
      activeInflight.clear();
      endpoints.clear();
      lastHypotheses.clear();
      chan.clear();
      liveSoftSplitChannels.clear();
      if (liveStream) {
        clearAllLiveIdleTimers();
        for (const [key, turn] of liveTurns.entries()) {
          if (turn.lastText.trim()) {
            opts.sink.draft?.({
              ...segOf(turn.name, key, '', turn.onsetMs, turn.onsetMs, false, turn.lastLang),
              segment_id: turn.segmentId,
              confidence: 0,
            });
          }
          participants.delete(key);
          sourceChannels.delete(key);
        }
        for (const key of [...liveFinalWaiters.keys()]) resolveLiveWaiters(key);
        liveTurns.clear();
        liveStream.discard();
      }
      mgr.clearBuffers();
    },
    flush: async () => {
      if (liveStream) {
        clearAllLiveIdleTimers();
        for (const [ch, st] of [...chan.entries()]) {
          chan.delete(ch);
          closeTurn(st.key);
        }
        while (liveClosing.size) await Promise.all([...liveClosing]);
        return;
      }
      for (const st of chan.values()) await mgr.flushSpeaker(st.key, true);
      await settle();
    },
    dispose: async () => {
      disposed = true; endpoints.clear();
      if (liveStream) {
        clearAllLiveIdleTimers();
        for (const [ch, st] of [...chan.entries()]) {
          chan.delete(ch);
          closeTurn(st.key);
        }
        while (liveClosing.size) await Promise.all([...liveClosing]);
        unsubscribeLive?.();
        liveTurns.clear();
      } else {
        for (const st of chan.values()) await mgr.flushSpeaker(st.key, true);
        await settle();
        mgr.removeAll();
      }
      lastHypotheses.clear();
      activeInflight.clear();
      timeline.release(session);
      await opts.sink.finalize();
    },
  };
}
