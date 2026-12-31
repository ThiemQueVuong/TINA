import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { WebModelsPanel } from "../WebModelsPanel";
import * as settingsApi from "../../surfaces/settingsApi";

vi.mock("../../surfaces/settingsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../surfaces/settingsApi")>()),
  getModelPrefs: vi.fn(),
  setModelPrefs: vi.fn(),
  getGlobalSetting: vi.fn(),
  setGlobalSetting: vi.fn(),
  getTranscriptionPrefs: vi.fn(),
  setTranscriptionPrefs: vi.fn(),
  getAsrRuntime: vi.fn(),
  setAsrRuntime: vi.fn(),
  testTranscription: vi.fn(),
}));

const runtimeFixture = (
  backend: settingsApi.ManagedAsrBackend = "tinyasr",
  enabled = true,
): settingsApi.AsrRuntime => ({
  instance: "test-instance",
  account: { backend, enabled, revision: 2 },
  counts: { tinyasr: backend === "tinyasr" && enabled ? 1 : 0 },
  workers: {
    tinyasr: { running: true, ready: true, device: "cpu", draining: false },
  },
  operation: null,
  last_error: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(JSON.stringify({ connected: false }), { status: 200 })),
  );
  vi.mocked(settingsApi.getModelPrefs).mockResolvedValue({});
  vi.mocked(settingsApi.getGlobalSetting).mockResolvedValue({
    default_backend: "tinyasr",
    tinyasr_url: "http://tinyasr:8000",
  });
  vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(runtimeFixture("tinyasr", true));
  vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
    backend: "tinyasr",
    default_backend: "tinyasr",
    available_backends: ["default", "custom", "tinyasr"],
    effective: { backend: "tinyasr", label: "TinyASR · Streaming CPU", model: "TelegramMessenger/TinyASR", source: "user" },
  });
  vi.mocked(settingsApi.setTranscriptionPrefs).mockImplementation(async (update) => ({
    backend: (update.backend as settingsApi.TranscriptionPrefs["backend"]) ?? "tinyasr",
    default_backend: "tinyasr",
    available_backends: ["default", "custom", "tinyasr"],
    effective: {
      backend: update.backend ?? "tinyasr",
      label: "TinyASR · Streaming CPU",
      model: "TelegramMessenger/TinyASR",
      source: "user",
    },
  }));
  vi.mocked(settingsApi.setAsrRuntime).mockImplementation(async (backend, enabled) =>
    runtimeFixture(backend, enabled),
  );
  vi.mocked(settingsApi.testTranscription).mockResolvedValue({
    ok: true,
    summary: "TinyASR worker responded in 35 ms.",
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WebModelsPanel 1-click Speech-to-Text compute selector", () => {
  it("shows only TinyASR (Streaming CPU) with zero URL/token inputs", async () => {
    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));

    const group = await screen.findByRole("radiogroup", { name: "Transcription compute backend" });
    const radios = within(group).getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(1);
    expect(radios.map((r) => r.value)).toEqual(["tinyasr"]);

    const tinyasr = within(group).getByRole("radio", { name: "TinyASR (Streaming CPU)" }) as HTMLInputElement;
    await waitFor(() => expect(tinyasr.checked).toBe(true));
    expect(tinyasr.disabled).toBe(false);

    expect(screen.queryByText(/VieGem/i)).toBeNull();
    expect(screen.queryByText(/GPU \(CUDA\)/i)).toBeNull();
    expect(screen.queryByText(/GPU \(MacBook\)/i)).toBeNull();
    expect(screen.queryByLabelText(/endpoint URL/i)).toBeNull();
    expect(screen.queryByLabelText(/token/i)).toBeNull();
  });

  it("pauses, resumes, and tests TinyASR via ASR controller", async () => {
    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));

    const group = await screen.findByRole("radiogroup", { name: "Transcription compute backend" });
    const tinyasr = within(group).getByRole("radio", { name: "TinyASR (Streaming CPU)" }) as HTMLInputElement;
    await waitFor(() => expect(tinyasr.checked).toBe(true));

    fireEvent.click(screen.getByRole("button", { name: /Test connection/i }));
    await waitFor(() => expect(settingsApi.testTranscription).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("TinyASR worker responded in 35 ms.")).toBeTruthy();

    const powerSwitch = screen.getByRole("switch", { name: "Transcription for my account" });
    fireEvent.click(powerSwitch);
    await waitFor(() => expect(settingsApi.setAsrRuntime).toHaveBeenCalledWith("tinyasr", false, 2));
  });

  it("exposes TinyASR endpoint in Global Transcription Backend without retired VieGem/GPU slots", async () => {
    vi.mocked(settingsApi.setGlobalSetting).mockResolvedValue({
      default_backend: "tinyasr",
      tinyasr_url: "http://host.docker.internal:18008",
    });

    render(<WebModelsPanel scopeMode="global" />);
    const select = (await screen.findByLabelText("Default backend")) as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(["tinyasr", "deployment", "funasr", "sherpa"]);

    expect(screen.queryByLabelText(/VieGem/i)).toBeNull();
    expect(screen.queryByLabelText(/NVIDIA/i)).toBeNull();
    expect(screen.queryByLabelText(/MacBook/i)).toBeNull();

    const tinyasrUrl = screen.getByLabelText("TinyASR · Streaming CPU endpoint");
    fireEvent.change(tinyasrUrl, { target: { value: "http://host.docker.internal:18008" } });
    fireEvent.click(screen.getByRole("button", { name: "Save global transcription" }));

    await waitFor(() =>
      expect(settingsApi.setGlobalSetting).toHaveBeenCalledWith("transcription", {
        tinyasr_url: "http://host.docker.internal:18008",
      }),
    );
  });

  it("shows unavailable state (never fake Ready) when runtime fails and reuses displayed revision on update", async () => {
    vi.mocked(settingsApi.getAsrRuntime).mockRejectedValue(new Error("control plane down"));
    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));

    await screen.findByText("ASR control is unavailable. Retry shortly.");
    expect(screen.queryByText(/^Ready$/i)).toBeNull();
    expect(screen.queryByText(/^Running$/i)).toBeNull();
    const powerSwitch = screen.getByRole("switch", { name: "Transcription for my account" }) as HTMLButtonElement;
    expect(powerSwitch.disabled).toBe(true);
    const failedGroup = screen.getByRole("radiogroup", { name: "Transcription compute backend" });
    for (const radio of within(failedGroup).getAllByRole("radio") as HTMLInputElement[]) {
      expect(radio.disabled).toBe(true);
    }
    const testBtn = screen.getByRole("button", { name: /Test connection/i }) as HTMLButtonElement;
    expect(testBtn.disabled).toBe(true);
    cleanup();

    vi.clearAllMocks();
    vi.mocked(settingsApi.getModelPrefs).mockResolvedValue({});
    vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(runtimeFixture("tinyasr", false));
    vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
      backend: "tinyasr",
      default_backend: "tinyasr",
      available_backends: ["default", "custom", "tinyasr"],
      effective: { backend: "tinyasr", label: "TinyASR · Streaming CPU", model: "TelegramMessenger/TinyASR", source: "user" },
    });
    vi.mocked(settingsApi.setAsrRuntime).mockResolvedValue(runtimeFixture("tinyasr", true));

    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));
    const group = await screen.findByRole("radiogroup", { name: "Transcription compute backend" });
    const tinyasr = within(group).getByRole("radio", { name: "TinyASR (Streaming CPU)" }) as HTMLInputElement;
    await waitFor(() => expect(tinyasr.disabled).toBe(false));
    const callsBeforeClick = vi.mocked(settingsApi.getAsrRuntime).mock.calls.length;
    fireEvent.click(screen.getByRole("switch", { name: "Transcription for my account" }));
    await waitFor(() => expect(settingsApi.setAsrRuntime).toHaveBeenCalledWith("tinyasr", true, 2));
    expect(vi.mocked(settingsApi.getAsrRuntime).mock.calls.length).toBe(callsBeforeClick);
  });

  it("flips worker badge from Running to Unavailable when subsequent polls fail", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(runtimeFixture("tinyasr", true));

      render(<WebModelsPanel scopeMode="personal" />);
      fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(screen.getByText("Running")).toBeTruthy();

      // Subsequent polls fail -> two consecutive failures flip runtimeFetchError -> badge must show Unavailable, never stale Running.
      vi.mocked(settingsApi.getAsrRuntime).mockRejectedValue(new Error("controller lost"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(screen.queryByText("Running")).toBeNull();
      expect(screen.getByText("Unavailable")).toBeTruthy();
      expect(screen.getAllByText("ASR control is unavailable. Retry shortly.")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never falsely selects TinyASR for non-TinyASR or absent-runtime states and shows Other provider", async () => {
    vi.mocked(settingsApi.getAsrRuntime).mockRejectedValue(new Error("no controller"));
    vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
      backend: "default",
      default_backend: "deployment",
      available_backends: ["default", "custom", "tinyasr"],
      effective: { backend: "deployment", label: "Deployment endpoint", model: null, source: "environment" },
    });

    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));

    const group = await screen.findByRole("radiogroup", { name: "Transcription compute backend" });
    const tinyasr = within(group).getByRole("radio", { name: "TinyASR (Streaming CPU)" }) as HTMLInputElement;
    await screen.findByText("ASR control is unavailable. Retry shortly.");
    expect(tinyasr.checked).toBe(false);
    expect(screen.getByText("Other provider")).toBeTruthy();
  });

  it("allows clicking the sole TinyASR card to resume when paused or start when stopped", async () => {
    // 1) Paused account -> clicking already-checked TinyASR card resumes it.
    vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(runtimeFixture("tinyasr", false));
    vi.mocked(settingsApi.setAsrRuntime).mockResolvedValue(runtimeFixture("tinyasr", true));

    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));

    const group = await screen.findByRole("radiogroup", { name: "Transcription compute backend" });
    const tinyasr = within(group).getByRole("radio", { name: "TinyASR (Streaming CPU)" }) as HTMLInputElement;
    await waitFor(() => expect(tinyasr.checked).toBe(true));
    expect(tinyasr.disabled).toBe(false);
    fireEvent.click(tinyasr);
    await waitFor(() => expect(settingsApi.setAsrRuntime).toHaveBeenCalledWith("tinyasr", true, 2));
    cleanup();

    // 2) Enabled account with stopped worker ("Stopped · Click to start") -> clicking card starts it.
    vi.clearAllMocks();
    vi.mocked(settingsApi.getModelPrefs).mockResolvedValue({});
    vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
      backend: "tinyasr",
      default_backend: "tinyasr",
      available_backends: ["default", "custom", "tinyasr"],
      effective: { backend: "tinyasr", label: "TinyASR · Streaming CPU", model: "TelegramMessenger/TinyASR", source: "user" },
    });
    vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue({
      ...runtimeFixture("tinyasr", true),
      workers: { tinyasr: { running: false, ready: false, device: "cpu", draining: false } },
    });
    vi.mocked(settingsApi.setAsrRuntime).mockResolvedValue(runtimeFixture("tinyasr", true));

    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));
    await screen.findByText("Stopped · Click to start");
    const stoppedRadio = screen.getByRole("radio", { name: "TinyASR (Streaming CPU)" }) as HTMLInputElement;
    await waitFor(() => expect(stoppedRadio.checked).toBe(true));
    fireEvent.click(stoppedRadio);
    await waitFor(() => expect(settingsApi.setAsrRuntime).toHaveBeenCalledWith("tinyasr", true, 2));
  });

  it("defaults absent global default_backend to deployment so switching to TinyASR persists default_backend", async () => {
    vi.mocked(settingsApi.getGlobalSetting).mockResolvedValue({});
    vi.mocked(settingsApi.setGlobalSetting).mockResolvedValue({
      default_backend: "tinyasr",
      tinyasr_url: "http://tinyasr:8000",
    });

    render(<WebModelsPanel scopeMode="global" />);
    const select = (await screen.findByLabelText("Default backend")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("deployment"));

    fireEvent.change(select, { target: { value: "tinyasr" } });
    fireEvent.change(screen.getByLabelText("TinyASR · Streaming CPU endpoint"), {
      target: { value: "http://tinyasr:8000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save global transcription" }));

    await waitFor(() =>
      expect(settingsApi.setGlobalSetting).toHaveBeenCalledWith("transcription", {
        default_backend: "tinyasr",
        tinyasr_url: "http://tinyasr:8000",
      }),
    );
  });

  it("re-activates checked TinyASR radio via Space and Enter keys", async () => {
    vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(runtimeFixture("tinyasr", false));
    vi.mocked(settingsApi.setAsrRuntime).mockResolvedValue(runtimeFixture("tinyasr", true));

    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));
    const radio = (await screen.findByRole("radio", { name: "TinyASR (Streaming CPU)" })) as HTMLInputElement;
    await waitFor(() => expect(radio.checked).toBe(true));

    fireEvent.keyDown(radio, { key: " " });
    await waitFor(() => expect(settingsApi.setAsrRuntime).toHaveBeenCalledWith("tinyasr", true, 2));
    cleanup();

    vi.clearAllMocks();
    vi.mocked(settingsApi.getModelPrefs).mockResolvedValue({});
    vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
      backend: "tinyasr",
      default_backend: "tinyasr",
      available_backends: ["default", "custom", "tinyasr"],
      effective: { backend: "tinyasr", label: "TinyASR · Streaming CPU", model: "TelegramMessenger/TinyASR", source: "user" },
    });
    vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue({
      ...runtimeFixture("tinyasr", true),
      workers: { tinyasr: { running: false, ready: false, device: "cpu", draining: false } },
    });
    vi.mocked(settingsApi.setAsrRuntime).mockResolvedValue(runtimeFixture("tinyasr", true));

    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));
    const stopped = (await screen.findByRole("radio", { name: "TinyASR (Streaming CPU)" })) as HTMLInputElement;
    await waitFor(() => expect(stopped.checked).toBe(true));

    fireEvent.keyDown(stopped, { key: "Enter" });
    await waitFor(() => expect(settingsApi.setAsrRuntime).toHaveBeenCalledWith("tinyasr", true, 2));
  });

  it("trusts polled runtime.account.backend=null over stale prefs and lets paused non-TinyASR accounts resume", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(runtimeFixture("tinyasr", true));
      render(<WebModelsPanel scopeMode="personal" />);
      fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      const radio = screen.getByRole("radio", { name: "TinyASR (Streaming CPU)" }) as HTMLInputElement;
      expect(radio.checked).toBe(true);

      // Next poll reports backend=null (changed in another tab or admin changed default_backend).
      vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue({
        instance: "test-instance",
        account: { backend: null, enabled: true, revision: 3 },
        counts: { tinyasr: 0 },
        workers: { tinyasr: { running: false, ready: false, device: "cpu", draining: false } },
        operation: null,
        last_error: null,
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
      expect(radio.checked).toBe(false);
      expect(screen.getByText("Other provider")).toBeTruthy();
      const sw = screen.getByRole("switch", { name: "Transcription for my account" }) as HTMLButtonElement;
      expect(sw.disabled).toBe(true);
      expect(sw.getAttribute("aria-checked")).toBe("false");
    } finally {
      vi.useRealTimers();
    }
    cleanup();

    vi.clearAllMocks();
    vi.mocked(settingsApi.getModelPrefs).mockResolvedValue({});
    vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
      backend: "default",
      runtime_enabled: false,
      default_backend: "deployment",
      available_backends: ["default", "custom"],
      effective: { backend: "deployment", label: "Deployment endpoint", model: null, source: "environment" },
    });
    vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue({
      instance: "test-instance",
      account: { backend: null, enabled: false, revision: 5 },
      counts: {},
      workers: {},
      operation: null,
      last_error: null,
    });
    vi.mocked(settingsApi.setTranscriptionPrefs).mockResolvedValue({
      backend: "default",
      runtime_enabled: true,
      default_backend: "deployment",
      available_backends: ["default", "custom"],
      effective: { backend: "deployment", label: "Deployment endpoint", model: null, source: "environment" },
    });

    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));
    const resumeSwitch = (await screen.findByRole("switch", { name: "Transcription for my account" })) as HTMLButtonElement;
    await waitFor(() => expect(resumeSwitch.disabled).toBe(false));
    expect(resumeSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(resumeSwitch);
    await waitFor(() => expect(settingsApi.setTranscriptionPrefs).toHaveBeenCalledWith({ runtime_enabled: "true" }));
  });

  it("renders URL inputs for deployment/funasr/sherpa and preserves env-managed tinyasr_url after Save", async () => {
    vi.mocked(settingsApi.getGlobalSetting).mockResolvedValue({
      default_backend: "deployment",
      tinyasr_url: "http://tinyasr:8000",
    });
    vi.mocked(settingsApi.setGlobalSetting).mockImplementation(async (_key, update) => ({
      default_backend: update.default_backend ?? "deployment",
      funasr_url: update.funasr_url ?? "",
      sherpa_url: update.sherpa_url ?? "",
      url: update.url ?? "",
      tinyasr_url: "http://tinyasr:8000",
    }));

    render(<WebModelsPanel scopeMode="global" />);
    const select = (await screen.findByLabelText("Default backend")) as HTMLSelectElement;
    expect(screen.getByLabelText("Deployment endpoint URL")).toBeTruthy();
    expect(screen.getByLabelText("Deployment token")).toBeTruthy();

    fireEvent.change(select, { target: { value: "funasr" } });
    fireEvent.change(screen.getByLabelText("FunASR endpoint URL"), {
      target: { value: "http://host.docker.internal:18000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save global transcription" }));

    await waitFor(() =>
      expect(settingsApi.setGlobalSetting).toHaveBeenCalledWith("transcription", {
        default_backend: "funasr",
        funasr_url: "http://host.docker.internal:18000",
      }),
    );
    expect((screen.getByLabelText("TinyASR · Streaming CPU endpoint") as HTMLInputElement).value).toBe("http://tinyasr:8000");

    fireEvent.change(select, { target: { value: "sherpa" } });
    fireEvent.change(screen.getByLabelText("Sherpa endpoint URL"), {
      target: { value: "http://host.docker.internal:18001" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save global transcription" }));

    await waitFor(() =>
      expect(settingsApi.setGlobalSetting).toHaveBeenCalledWith("transcription", {
        default_backend: "sherpa",
        sherpa_url: "http://host.docker.internal:18001",
      }),
    );
  });
});
