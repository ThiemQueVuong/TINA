import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

const mockReadAll = vi.fn();
const mockReadOne = vi.fn();
const mockPostAction = vi.fn();

vi.mock("../../surfaces/liveMeetingStateApi", async () => {
  const actual = await vi.importActual<typeof import("../../surfaces/liveMeetingStateApi")>(
    "../../surfaces/liveMeetingStateApi",
  );
  return {
    ...actual,
    readAllLiveMeetingState: (...args: unknown[]) => mockReadAll(...args),
    readLiveMeetingState: (...args: unknown[]) => mockReadOne(...args),
    postLiveMeetingStateAction: (...args: unknown[]) => mockPostAction(...args),
  };
});

import { useLiveAssistState } from "../useLiveAssistState";
import { useMeetingLive } from "../../surfaces/meetingLive";
import { LiveMeetingState } from "../../surfaces/LiveMeetingState";
import type { LiveMeetingStateSnapshot } from "../../surfaces/liveMeetingStateApi";

function snap(revision: number, overrides: Partial<LiveMeetingStateSnapshot> = {}): LiveMeetingStateSnapshot {
  return {
    configured: true,
    enabled: true,
    can_configure: true,
    readonly: false,
    revision,
    items: [],
    ...overrides,
  };
}

function Harness({
  meetingId,
  phase = "live",
  streamConnected = false,
  streamRevision,
  streamReconnects = 0,
}: {
  meetingId: string;
  phase?: "loading" | "prep" | "live" | "post";
  streamConnected?: boolean;
  streamRevision?: number;
  streamReconnects?: number;
}) {
  const hook = useLiveAssistState({
    meetingId,
    phase,
    streamConnected,
    streamRevision,
    streamReconnects,
  });
  return (
    <div>
      <span data-testid="rev">{hook.state?.revision ?? "none"}</span>
      <button type="button" onClick={() => void hook.runAction("edit", { id: "g", patch: { text: "x" } })}>
        mutate
      </button>
    </div>
  );
}

describe("Live Assist realtime SSE revision push (Gói 3)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockReadAll.mockReset();
    mockReadOne.mockReset();
    mockPostAction.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("wakes immediately on SSE live-assist-revision and drops idle polling from 5s to 60s when connected", async () => {
    mockReadAll.mockResolvedValueOnce(snap(3));
    mockReadOne.mockResolvedValueOnce(snap(4)).mockResolvedValueOnce(snap(5));

    const { rerender } = render(
      <Harness meetingId="77" streamConnected={true} streamRevision={undefined} />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("rev").textContent).toBe("3");
    expect(mockReadAll).toHaveBeenCalledTimes(1);
    expect(mockReadOne).toHaveBeenCalledTimes(0);

    // 30 seconds of silence with SSE connected → ZERO 5s poll spam!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(mockReadOne).toHaveBeenCalledTimes(0);

    // SSE pushes revision 4 → refreshes IMMEDIATELY without waiting for timer
    rerender(<Harness meetingId="77" streamConnected={true} streamRevision={4} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockReadOne).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("rev").textContent).toBe("4");

    // Duplicate/stale revision <= 4 is ignored (no redundant GET)
    rerender(<Harness meetingId="77" streamConnected={true} streamRevision={4} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockReadOne).toHaveBeenCalledTimes(1);

    // Safety-net 60s timer eventually fires once
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mockReadOne).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("rev").textContent).toBe("5");
  });

  it("restores 5s fallback polling on SSE disconnect and runs catch-up refresh on reconnect", async () => {
    mockReadAll.mockResolvedValueOnce(snap(10));
    mockReadOne.mockResolvedValueOnce(snap(11)).mockResolvedValueOnce(snap(12));

    const { rerender } = render(<Harness meetingId="78" streamConnected={true} streamReconnects={0} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("rev").textContent).toBe("10");

    // SSE disconnects → switches back to 5s fallback polling
    rerender(<Harness meetingId="78" streamConnected={false} streamReconnects={1} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(mockReadOne).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("rev").textContent).toBe("11");

    // SSE reconnects → immediately performs one catch-up refresh
    rerender(<Harness meetingId="78" streamConnected={true} streamReconnects={1} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockReadOne).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("rev").textContent).toBe("12");
  });

  it("avoids redundant GET when SSE echo matches in-flight mutation revision, but wakes if a newer revision arrives during busy", async () => {
    let resolveMutation!: (value: LiveMeetingStateSnapshot) => void;
    mockReadAll.mockResolvedValueOnce(snap(20));
    mockPostAction.mockImplementationOnce(
      () =>
        new Promise<LiveMeetingStateSnapshot>((resolve) => {
          resolveMutation = resolve;
        }),
    );
    mockReadOne.mockResolvedValueOnce(snap(22));

    const { rerender } = render(<Harness meetingId="79" streamConnected={true} />);
    await act(async () => {
      await Promise.resolve();
    });

    // Start mutation (busy=true)
    act(() => {
      screen.getByRole("button", { name: "mutate" }).click();
    });

    // SSE delivers rev 21 (own edit echo) while mutation is still in flight
    rerender(<Harness meetingId="79" streamConnected={true} streamRevision={21} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockReadOne).toHaveBeenCalledTimes(0);

    // Resolve mutation at rev 21 → matches pending rev 21, so NO redundant GET fires!
    await act(async () => {
      resolveMutation(snap(21));
      await Promise.resolve();
    });
    expect(screen.getByTestId("rev").textContent).toBe("21");
    expect(mockReadOne).toHaveBeenCalledTimes(0);

    // Next mutation: SSE pushes rev 22 (> mutation's rev 21) while busy → fires once after busy clears
    mockPostAction.mockImplementationOnce(
      () =>
        new Promise<LiveMeetingStateSnapshot>((resolve) => {
          resolveMutation = resolve;
        }),
    );
    act(() => {
      screen.getByRole("button", { name: "mutate" }).click();
    });
    rerender(<Harness meetingId="79" streamConnected={true} streamRevision={22} />);
    await act(async () => {
      resolveMutation(snap(21));
      await Promise.resolve();
    });
    expect(mockReadOne).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("rev").textContent).toBe("22");
  });

  it("meetingLive store parses live-assist-revision SSE events monotonically", () => {
    const origEventSource = globalThis.EventSource;
    const instances: FakeES[] = [];
    class FakeES {
      url: string;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string; lastEventId?: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      closed = false;
      constructor(url: string) {
        this.url = url;
        instances.push(this);
      }
      close() {
        this.closed = true;
      }
    }
    globalThis.EventSource = FakeES as unknown as typeof EventSource;

    function LiveProbe() {
      const s = useMeetingLive("999", "sess-999");
      return <span data-testid="live-rev">{s.liveAssistRevision ?? "none"}</span>;
    }

    try {
      render(<LiveProbe />);
      const es = instances[instances.length - 1];
      expect(es.url).toContain("meeting_id=999");
      act(() => {
        es.onopen?.();
        es.onmessage?.({ data: JSON.stringify({ type: "live-assist-revision", revision: 9, role: "fast" }) });
      });
      expect(screen.getByTestId("live-rev").textContent).toBe("9");

      // Out-of-order lower revision does not regress monotonic watermark
      act(() => {
        es.onmessage?.({ data: JSON.stringify({ type: "live-assist-revision", revision: 7, role: "fast" }) });
      });
      expect(screen.getByTestId("live-rev").textContent).toBe("9");

      act(() => {
        es.onmessage?.({ data: JSON.stringify({ type: "live-assist-revision", revision: 12, role: "reason" }) });
      });
      expect(screen.getByTestId("live-rev").textContent).toBe("12");
    } finally {
      cleanup();
      globalThis.EventSource = origEventSource;
    }
  });

  it("does not refetch immutable completed post-meeting snapshots on late SSE reconnect", async () => {
    mockReadAll.mockResolvedValueOnce(
      snap(30, { readonly: true, final: "complete" }),
    );

    const { rerender } = render(
      <Harness
        meetingId="80"
        phase="post"
        streamConnected={false}
        streamReconnects={0}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("rev").textContent).toBe("30");
    expect(mockReadAll).toHaveBeenCalledTimes(1);

    // Late SSE reconnect on an already finalized post-meeting snapshot must NOT refetch or arm polling
    rerender(
      <Harness
        meetingId="80"
        phase="post"
        streamConnected={true}
        streamReconnects={1}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mockReadOne).toHaveBeenCalledTimes(0);

    // Disconnect likewise must NOT arm 5s fallback polling on completed post-meeting snapshot
    rerender(
      <Harness
        meetingId="80"
        phase="post"
        streamConnected={false}
        streamReconnects={2}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(mockReadOne).toHaveBeenCalledTimes(0);
  });

  it("LiveMeetingState modal drops from 60s to 5s on SSE disconnect and flushes queued SSE revision after busy mutation", async () => {
    const origFetch = globalThis.fetch;
    const origShowModal = HTMLDialogElement.prototype.showModal;
    const origClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    };

    let resolveEdit!: (res: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/me")) {
        return Promise.resolve(new Response("{}", { status: 403 }));
      }
      if (url.includes("/state/edit")) {
        return new Promise<Response>((resolve) => {
          resolveEdit = resolve;
        });
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    try {
      mockReadAll.mockResolvedValueOnce(
        snap(40, { goal: { text: "Ship Gói 3", revision: 1 } }),
      );
      mockReadOne
        .mockResolvedValueOnce(snap(41, { goal: { text: "Ship Gói 3", revision: 1 } }))
        .mockResolvedValueOnce(snap(43, { goal: { text: "Ship Gói 3 + review", revision: 2 } }));

      const { rerender } = render(
        <LiveMeetingState
          meetingId="81"
          advanced
          streamConnected={true}
          streamRevision={40}
        />,
      );

      // Open modal
      await act(async () => {
        screen.getByRole("button", { name: "Advanced controls" }).click();
        await Promise.resolve();
      });
      expect(mockReadAll).toHaveBeenCalledTimes(1);

      // While connected, 20s passes with no 5s poll spam
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(mockReadOne).toHaveBeenCalledTimes(0);

      // SSE disconnects → modal immediately reschedules from 60s down to 5s!
      rerender(
        <LiveMeetingState
          meetingId="81"
          advanced
          streamConnected={false}
          streamRevision={40}
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(mockReadOne).toHaveBeenCalledTimes(1);

      // Start an edit mutation (pending = true)
      await act(async () => {
        screen.getByRole("button", { name: "Edit goal" }).click();
      });
      await act(async () => {
        screen.getByRole("button", { name: "Save field" }).click();
      });

      // While edit is in flight, SSE pushes revision 43 (> edit response revision 42)
      rerender(
        <LiveMeetingState
          meetingId="81"
          advanced
          streamConnected={true}
          streamRevision={43}
        />,
      );
      expect(mockReadOne).toHaveBeenCalledTimes(1);

      // Resolve edit at revision 42 → queued revision 43 flushes immediately once pending clears!
      await act(async () => {
        resolveEdit(
          new Response(
            JSON.stringify(snap(42, { goal: { text: "Ship Gói 3", revision: 2 } })),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockReadOne).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      globalThis.fetch = origFetch;
      HTMLDialogElement.prototype.showModal = origShowModal;
      HTMLDialogElement.prototype.close = origClose;
    }
  });

  it("auto-syncs browser timezone once when live auto-enabled meeting has default timezone_source", async () => {
    const expectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const defaultCfg = {
      fast_seconds: 15,
      reason_seconds: 60,
      timezone: "UTC",
      timezone_source: "default",
      eagerness: "normal",
      approval: "host",
      approvers: [],
      quorum: 1,
    };
    mockReadAll.mockResolvedValueOnce(snap(50, { config: defaultCfg }));
    mockPostAction.mockResolvedValueOnce(
      snap(51, { config: { ...defaultCfg, timezone: expectedTz, timezone_source: "host" } }),
    );

    const { rerender } = render(<Harness meetingId="82" phase="live" streamConnected={true} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockPostAction).toHaveBeenCalledTimes(1);
    expect(mockPostAction).toHaveBeenCalledWith("82", "configure", { timezone: expectedTz });
    expect(screen.getByTestId("rev").textContent).toBe("51");

    // Non-owner or already host-configured meetings never auto-sync timezone
    mockReadAll.mockResolvedValueOnce(snap(60, { can_configure: false, config: defaultCfg }));
    rerender(<Harness meetingId="83" phase="live" streamConnected={true} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockPostAction).toHaveBeenCalledTimes(1);

    // Late auto-timezone response with a stale revision must NOT regress a newer SSE snapshot
    let resolveLateTz!: (value: LiveMeetingStateSnapshot) => void;
    mockReadAll.mockResolvedValueOnce(snap(70, { config: defaultCfg }));
    mockReadOne.mockResolvedValueOnce(snap(75, { config: { ...defaultCfg, timezone: expectedTz, timezone_source: "host" } }));
    mockPostAction.mockImplementationOnce(
      () => new Promise<LiveMeetingStateSnapshot>((resolve) => { resolveLateTz = resolve; }),
    );
    rerender(<Harness meetingId="84" phase="live" streamConnected={true} streamRevision={70} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockPostAction).toHaveBeenCalledTimes(2);
    // SSE pushes revision 75 before auto-timezone configure returns rev 71
    rerender(<Harness meetingId="84" phase="live" streamConnected={true} streamRevision={75} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("rev").textContent).toBe("75");
    await act(async () => {
      resolveLateTz(snap(71, { config: { ...defaultCfg, timezone: expectedTz, timezone_source: "host" } }));
      await Promise.resolve();
    });
    expect(screen.getByTestId("rev").textContent).toBe("75");
  });
});
