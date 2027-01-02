import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

function loadCaptureSettings() {
  const context = {};
  context.globalThis = context;
  vm.runInNewContext(
    readFileSync(new URL("./capture-settings.js", import.meta.url), "utf8"),
    context
  );
  return context.TinaCaptureSettings;
}

test("audio diagnostics distinguish configured AEC from processed audio and show fallback and clipping", () => {
  const { audioProcessingLabel } = loadCaptureSettings();
  assert.equal(audioProcessingLabel({ running: false }), "Not recording");
  assert.equal(audioProcessingLabel({ running: true, paused: true }), "Paused");
  assert.match(audioProcessingLabel({ running: true }), /Waiting/);
  assert.match(audioProcessingLabel({ running: true, audio_processing: {
    aec: false, fallback_reason: "Desktop lacks sample-index.v1",
  } }), /Original mic.*sample-index/);
  const audio = { aec: true, residual_suppression: true, high_pass_hz: 70, noise_suppression_db: -3 };
  assert.match(audioProcessingLabel({ running: true, audio_processing: audio }), /ready.*waiting.*0 blocks processed/);
  const active = audioProcessingLabel({ running: true, audio_processing: {
    ...audio, processed_blocks: 12, bypassed_samples: 160, mic_clipped_samples: 2,
  } });
  assert.match(active, /AEC processing.*70 Hz.*-3 dB.*12 blocks.*160 samples bypassed.*2 mic samples clipped/);
  assert.doesNotMatch(active, /waiting/);
});

test("capture source selection maps to the audio channels TINA records", () => {
  const settings = loadCaptureSettings();

  assert.deepEqual({ ...settings.audioSourceFlags("both") }, {
    microphone: true,
    systemAudio: true,
  });
  assert.deepEqual({ ...settings.audioSourceFlags("microphone") }, {
    microphone: true,
    systemAudio: false,
  });
  assert.deepEqual({ ...settings.audioSourceFlags("system") }, {
    microphone: false,
    systemAudio: true,
  });
  assert.deepEqual({ ...settings.audioSourceFlags("unknown") }, {
    microphone: true,
    systemAudio: true,
  });
});

test("capture command arguments include every required Tauri field", () => {
  const settings = loadCaptureSettings();

  assert.deepEqual({ ...settings.startCaptureArgs({
    microphone: true,
    systemAudio: false,
    dictation: true,
  }) }, {
    microphone: true,
    systemAudio: false,
    dictation: true,
    liveTranslation: false,
    translationTarget: null,
  });
});

test("live translation arguments preserve the requested language", () => {
  const settings = loadCaptureSettings();

  assert.deepEqual({ ...settings.startCaptureArgs({
    microphone: false,
    systemAudio: true,
    dictation: false,
    liveTranslation: true,
    translationTarget: "vi",
  }) }, {
    microphone: false,
    systemAudio: true,
    dictation: false,
    liveTranslation: true,
    translationTarget: "vi",
  });
});

test("chime preview bypasses the disabled sound preference", () => {
  const settings = loadCaptureSettings();

  assert.equal(settings.shouldPlayChime(false), false);
  assert.equal(settings.shouldPlayChime(false, true), true);
  assert.equal(settings.shouldPlayChime(true), true);
});

test("the main window loads its capture contract helper before app.js", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(match => match[1]);

  assert.ok(scripts.indexOf("capture-settings.js") < scripts.indexOf("app.js"));
});

test("Dictation home and history expose accessible controls and reduced-motion states", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("./style.css", import.meta.url), "utf8");

  assert.match(html, /id="dictation-panel" class="mode-panel dictation-panel"/);
  assert.match(html, /id="dictation-toggle"[^>]*aria-pressed=/);
  assert.match(html, /id="history-list"[^>]*role="list"/);
  assert.match(html, /id="history-search"[^>]*aria-label=/);

  const reducedMotionRules = [...css.matchAll(
    /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g,
  )].map(match => match[1]);
  assert.ok(reducedMotionRules.some(rule =>
    rule.includes(".recording-dot")
    && rule.includes('#dictation-panel[data-hands-free="true"] .mic-orb')
    && rule.includes("animation: none !important")
  ));
});

test("Dictation home omits its preview while History remains available", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("./style.css", import.meta.url), "utf8");

  assert.doesNotMatch(html, /dictation-home-(?:recent|empty|stats-note|see-all)/);
  assert.doesNotMatch(app, /dictation-home-(?:recent|empty|see-all)/);
  assert.doesNotMatch(css, /dictation-home-(?:recent|empty|stats-note)|dictation-recent-|dictation-row-action/);
  assert.match(html, /data-mode="history"/);
  assert.match(html, /id="history-panel"/);
  assert.match(html, /id="dictation-stat-count"/);
});

test("session transcript keeps timestamp and speaker as separate styled fields", () => {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("./style.css", import.meta.url), "utf8");

  assert.match(app, /meta\.className='transcript-meta'/);
  assert.match(app, /time\.className='transcript-time-range'/);
  assert.match(app, /speaker\.className=`transcript-speaker/);
  assert.match(css, /\.transcript-time-range/);
  assert.match(css, /\.transcript-speaker\.is-you/);
  assert.match(css, /font-variant-numeric:\s*tabular-nums/);
});

test("P1-5, P1-6 & P1-16: live translation queue clears queued keys on error, prevents refresh target overwrite, and syncs subtitle overlay/controls", async () => {
  const appSrc = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const subHtml = readFileSync(new URL("./subtitles.html", import.meta.url), "utf8");
  const subJs = readFileSync(new URL("./subtitles.js", import.meta.url), "utf8");
  const captionsRs = readFileSync(new URL("../src-tauri/src/captions.rs", import.meta.url), "utf8");
  const mainRs = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
  const overlayRs = readFileSync(new URL("../src-tauri/src/overlay.rs", import.meta.url), "utf8");

  // 1. P1-5: Error path removes ALL dropped queue item keys from liveTranslationQueued,
  //    success clears error+retry, and Retry invokes retry_live_translations + resets both elements.
  assert.match(appSrc, /for\(const dropped of liveTranslationQueue\)liveTranslationQueued\.delete\(dropped\.key\)/);
  assert.match(appSrc, /liveTranslationDone\.add\(item\.key\);[\s\S]{0,120}\$\('live-translation-error'\)\.hidden=true;[\s\S]{0,120}\$\('live-translation-retry'\)\.hidden=true;/);
  assert.match(appSrc, /invoke\('retry_live_translations'\)/);

  // 2. P1-6: Optimistic #live-target updates are guarded against stale 1s refresh() overwrites,
  //    and drainLiveTranslations tracks liveTranslationGen so target switches are not blocked by stale drains.
  assert.match(appSrc, /if\(!liveTargetUpdating&&targetEpoch===liveTargetEpoch&&s\.live_translation&&s\.meeting&&s\.running&&s\.translation_target!==undefined\)/);
  assert.match(appSrc, /const gen=liveTranslationGen;/);
  assert.match(appSrc, /if\(liveTranslationGen!==gen\)return;/);

  // 3. P1-7: Rust Captions runs a native background translator thread unaffected by hidden WKWebView throttling.
  assert.match(captionsRs, /tina-live-translator/);
  assert.match(captionsRs, /"native_translator":\s*true/);
  assert.match(captionsRs, /"translation_error":/);
  assert.match(appSrc, /if\(snapshot\?\.native_translator\)/);

  // 4. P1-16: Deterministic set_subtitles_visible eliminates 400ms open race, Hide subtitles syncs liveOutputMode,
  //    #live-level-fill meter updates in refresh(), overlay includes caption_translation, and subtitles window has mode+retry.
  assert.match(mainRs, /fn set_subtitles_visible/);
  assert.match(appSrc, /invoke\('set_subtitles_visible',\{visible:Boolean\(visible\)\}\)/);
  assert.match(appSrc, /setLiveOutputMode\(nextVisible\?'subtitle':'transcript',false\)/);
  assert.match(appSrc, /const liveMeter=\$\('live-level-fill'\)/);
  assert.match(overlayRs, /"caption_translation":\s*last\["translation"\]/);
  assert.match(subHtml, /id="modeToggle"/);
  assert.match(subHtml, /id="retrySub"/);
  assert.match(subJs, /DISPLAY_MODES=\['bilingual','translated','original'\]/);
  assert.match(subJs, /invoke\('retry_live_translations'\)/);

  // 5. Behavioral runtime test: execute queueLiveTranslations + drainLiveTranslations on failure
  //    and confirm liveTranslationQueued is completely emptied (no segments stranded on "Translating…").
  const sliceStart = appSrc.indexOf("function liveTranslationKey(");
  const sliceEnd = appSrc.indexOf("function renderLiveCaptions(");
  assert.ok(sliceStart > 0 && sliceEnd > sliceStart);
  const elements = {
    "live-translation-error": { textContent: "", hidden: true },
    "live-translation-retry": { hidden: true },
  };
  let invokeCalls = 0;
  const ctx = {
    liveTarget: "en",
    latestCapture: { meeting: "m-1", running: true, live_translation: true, translation_target: "en" },
    liveTranslationGen: 0,
    liveTranslationBusy: false,
    liveActionError: "",
    liveNativeError: "",
    liveTranslationQueue: [],
    liveTranslationQueued: new Set(),
    liveTranslationDone: new Set(),
    liveTranslationFailed: new Set(),
    $: (id) => elements[id],
    invoke: async (cmd) => {
      invokeCalls += 1;
      if (cmd === "translate_live_caption") throw new Error("agent offline");
    },
  };
  vm.runInNewContext(appSrc.slice(sliceStart, sliceEnd), ctx);
  ctx.queueLiveTranslations(ctx.latestCapture, {
    segments: [
      { id: 1, text: "Câu một" },
      { id: 2, text: "Câu hai" },
      { id: 3, text: "Câu ba" },
    ],
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(invokeCalls, 1);
  assert.equal(ctx.liveTranslationFailed.size, 1);
  assert.equal(ctx.liveTranslationQueue.length, 0);
  assert.equal(ctx.liveTranslationQueued.size, 0, "dropped queue items must not remain leaked in liveTranslationQueued");
  assert.equal(elements["live-translation-error"].hidden, false);
  assert.equal(elements["live-translation-retry"].hidden, false);
});

test("R2 P1-15/P1-16/P1-17/P2-4: live meter scales via transform, native error isolation, failed_ids display, Condvar Rust translator & overlay sync", () => {
  const appSrc = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const cssSrc = readFileSync(new URL("./style.css", import.meta.url), "utf8");
  const subCss = readFileSync(new URL("./subtitles.css", import.meta.url), "utf8");
  const subJs = readFileSync(new URL("./subtitles.js", import.meta.url), "utf8");
  const captionsRs = readFileSync(new URL("../src-tauri/src/captions.rs", import.meta.url), "utf8");
  const captureRs = readFileSync(new URL("../src-tauri/src/capture.rs", import.meta.url), "utf8");
  const mainRs = readFileSync(new URL("../src-tauri/src/main.rs", import.meta.url), "utf8");
  const overlayRs = readFileSync(new URL("../src-tauri/src/overlay.rs", import.meta.url), "utf8");

  // P1-15: .live-meter > span uses width: 100% + scaleX(0) so transform: scaleX(...) is actually visible.
  assert.match(cssSrc, /\.live-meter\s*>\s*span\s*\{[^}]*width:\s*100%[^}]*transform:\s*scaleX\(0\)[^}]*transform-origin:\s*left center/);

  // P1-16: Rust Captions uses Condvar (no 250ms idle polling), skips >10k chars, exposes failed_ids, and capture.rs locks translation_target across init.
  assert.match(captionsRs, /translate_cv:\s*Condvar/);
  assert.match(captionsRs, /MAX_TRANSLATE_CHARS:\s*usize\s*=\s*10_000/);
  assert.match(captionsRs, /"failed_ids":\s*failed_ids/);
  assert.match(captureRs, /let target_guard = shared\.translation_target\.lock\(\)\.unwrap\(\);/);

  // P1-17 & P2-4: liveActionError survives 1s refresh() native polling, finally guards liveTranslationGen,
  // subtitles.css styles .status-bar, subtitles.js hides #retrySub on WS error, overlay.rs syncs payload.subtitles,
  // and main.rs caption_snapshot None branch includes native_translator/failed_ids.
  assert.match(appSrc, /if\(liveTranslationGen===gen\)liveTranslationQueued\.delete\(item\.key\)/);
  assert.match(appSrc, /nativeFailedIds\.has\(segment\.id\)/);
  assert.match(subCss, /\.status-bar\s*\{[^}]*display:\s*flex/);
  assert.match(subJs, /if\(retryBtn\)retryBtn\.hidden=Boolean\(error\)\|\|\(!translationError&&failedCount===0\);/);
  assert.match(overlayRs, /"captions"\s*=>[\s\S]{0,650}obj\.insert\("subtitles"\.into\(\),\s*json!\(next\)\)/);
  assert.match(mainRs, /"native_translator":\s*true[\s\S]{0,80}"failed_ids":\s*\[\]/);

  // Behavioral check: liveActionError is NOT wiped by healthy native_translator snapshot,
  // and stopping capture clears native error + Retry button.
  const sliceStart = appSrc.indexOf("function liveTranslationKey(");
  const sliceEnd = appSrc.indexOf("function renderLiveCaptions(");
  const elements = {
    "live-translation-error": { textContent: "Export failed", hidden: false },
    "live-translation-retry": { hidden: false },
  };
  const ctx = {
    liveTarget: "en",
    latestCapture: { meeting: "m-2", running: true, live_translation: true, translation_target: "en" },
    liveTranslationGen: 0,
    liveTranslationBusy: false,
    liveActionError: "Export failed",
    liveNativeError: "",
    liveTranslationQueue: [],
    liveTranslationQueued: new Set(),
    liveTranslationDone: new Set(),
    liveTranslationFailed: new Set(),
    $: (id) => elements[id],
    invoke: async () => {},
  };
  vm.runInNewContext(appSrc.slice(sliceStart, sliceEnd), ctx);
  ctx.queueLiveTranslations(ctx.latestCapture, { native_translator: true, translation_error: null, segments: [] });
  assert.equal(elements["live-translation-error"].hidden, false, "liveActionError must survive healthy native refresh");
  assert.equal(elements["live-translation-retry"].hidden, true);
  // Stopping session clears native error & hides Retry even when no liveActionError is set.
  ctx.liveActionError = "";
  ctx.liveNativeError = "Stale error";
  elements["live-translation-error"].hidden = false;
  elements["live-translation-retry"].hidden = false;
  ctx.queueLiveTranslations({ meeting: "m-2", running: false, live_translation: true, translation_target: "en" }, { native_translator: true });
  assert.equal(elements["live-translation-error"].hidden, true);
  assert.equal(elements["live-translation-retry"].hidden, true);
});
