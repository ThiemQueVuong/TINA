import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("next-auth/react", () => ({ signIn: vi.fn() }));
vi.mock("../AuthGate", () => ({ GoogleMark: () => <span aria-hidden="true">G</span> }));

import ConnectExtension from "../connect-extension/page";

const VALID_ID = "a".repeat(32);
const VALID_TOKEN = "B".repeat(43);

describe("ConnectExtension", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    window.history.replaceState(
      {},
      "",
      `/connect-extension?extension=${VALID_ID}&challenge=${VALID_TOKEN}&state=${VALID_TOKEN}`,
    );
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
    window.history.replaceState({}, "", "/");
  });

  it("prompts re-auth immediately when NextAuth session is present but /api/auth/me returns 401", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/session") {
        return new Response(JSON.stringify({ user: { email: "user@gmail.com" } }), { status: 200 });
      }
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ authenticated: false }), { status: 401 });
      }
      return new Response("{}", { status: 404 });
    });

    render(<ConnectExtension />);

    expect(
      await screen.findByText("Your TINA session has expired. Sign in with Google again to connect."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect extension" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in with Google" })).toBeTruthy();
  });

  it("shows session expired message and switches back to Google sign-in when authorize returns 401", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/session") {
        return new Response(JSON.stringify({ user: { email: "user@gmail.com" } }), { status: 200 });
      }
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ authenticated: true }), { status: 200 });
      }
      if (url === "/api/auth/extension/authorize") {
        return new Response(JSON.stringify({ error: "Sign in with Google before connecting" }), { status: 401 });
      }
      return new Response("{}", { status: 404 });
    });

    render(<ConnectExtension />);

    const connectBtn = await screen.findByRole("button", { name: "Connect extension" });
    fireEvent.click(connectBtn);

    await waitFor(() => {
      expect(
        screen.getByText("Your TINA session has expired. Sign in with Google again to connect."),
      ).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Connect extension" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in with Google" })).toBeTruthy();
  });

  it("surfaces the server error when authorize returns 403 origin mismatch", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/session") {
        return new Response(JSON.stringify({ user: { email: "user@gmail.com" } }), { status: 200 });
      }
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ authenticated: true }), { status: 200 });
      }
      if (url === "/api/auth/extension/authorize") {
        return new Response(JSON.stringify({ error: "This origin is not authorized" }), { status: 403 });
      }
      return new Response("{}", { status: 404 });
    });

    render(<ConnectExtension />);

    fireEvent.click(await screen.findByRole("button", { name: "Connect extension" }));
    expect(await screen.findByText("This origin is not authorized")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect extension" })).toBeTruthy();
  });
});
