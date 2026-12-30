// Lucian UX/UI Prompt #401 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#401
"use client";

import { useEffect, useState } from "react";
import { signIn } from "next-auth/react";
import { Check, UserRound } from "lucide-react";
import { GoogleMark } from "../AuthGate";
import "./tokens.css";
import styles from "./ConnectExtension.module.css";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export default function ConnectExtension() {
  const [request, setRequest] = useState<{ id: string; challenge: string; state: string; tab: boolean }>();
  const [complete, setComplete] = useState(false);
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState<"google" | "connect" | null>(null);

  useEffect(() => {
    const complete = new URLSearchParams(location.hash.slice(1)).has("code");
    setComplete(complete);
    if (complete) { setChecking(false); return; }
    const query = new URLSearchParams(location.search);
    const id = query.get("extension") || "";
    const challenge = query.get("challenge") || "";
    const state = query.get("state") || "";
    if (!/^[a-p]{32}$/.test(id) || !TOKEN.test(challenge) || !TOKEN.test(state)) {
      setChecking(false);
      return;
    }
    setRequest({ id, challenge, state, tab: query.get("mode") === "tab" });
    void Promise.all([
      fetch("/api/auth/session", { cache: "no-store" }),
      fetch("/api/auth/me", { cache: "no-store" }),
    ]).then(async ([sessionRes, meRes]) => {
      const session = sessionRes.ok ? await sessionRes.json().catch(() => null) : null;
      const sessionEmail = typeof session?.user?.email === "string" ? session.user.email : "";
      if (meRes.ok && sessionEmail) {
        setEmail(sessionEmail);
      } else if (meRes.status === 401 && sessionEmail.toLowerCase().endsWith("@gmail.com")) {
        setError("Your TINA session has expired. Sign in with Google again to connect.");
      }
    }).catch(() => {}).finally(() => setChecking(false));
  }, []);

  async function signInWithGoogle() {
    if (busy) return;
    setBusy("google");
    setError("");
    try {
      await signIn("google", { callbackUrl: location.href });
    } catch {
      setError("Could not open Google sign-in. Please try again.");
      setBusy(null);
    }
  }

  async function connect() {
    if (!request || busy) return;
    setBusy("connect");
    setError("");
    try {
      const response = await fetch("/api/auth/extension/authorize", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extension_id: request.id, challenge: request.challenge }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || typeof result?.code !== "string" || !TOKEN.test(result.code)) {
        if (response.status === 401) {
          setEmail("");
          throw new Error("Your TINA session has expired. Sign in with Google again to connect.");
        }
        const detail = typeof result?.error === "string" && result.error.trim() ? result.error.trim() : "";
        if (response.status === 403) {
          throw new Error(detail || "This origin is not authorized to connect the extension.");
        }
        throw new Error(detail || "Could not connect the extension to this TINA instance.");
      }
      const target = request.tab ? "/connect-extension" : `https://${request.id}.chromiumapp.org/tina`;
      location.replace(`${target}#${new URLSearchParams({ code: result.code, state: request.state })}`);
      setComplete(true);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not connect to TINA.");
      setBusy(null);
    }
  }

  const canConnect = email.toLowerCase().endsWith("@gmail.com");

  return (
    <main className={styles.stage} lang="en">
      <section className={styles.card} aria-labelledby="connect-title">
        <div className={styles.brand}>
          <img src="/tina-logo.svg" alt="" width={32} height={32} />
          <span>MeetTina</span>
        </div>
        <h1 id="connect-title" className={styles.title}>
          {complete ? "Return to MeetTina" : "Connect the MeetTina extension"}
        </h1>
        {complete ? (
          <p className={styles.complete} role="status">
            <Check size={18} aria-hidden="true" />
            Reopen the extension to check your connection.
          </p>
        ) : checking ? (
          <p className={styles.description} role="status">Checking sign-in status…</p>
        ) : !request ? (
          <p className={styles.description}>Open the MeetTina extension and select Sign in with Google to get started.</p>
        ) : (
          <>
            <p className={styles.description}>
              {canConnect
                ? "Confirm the Gmail account to use in the extension."
                : "Sign in with the Gmail account you use for MeetTina."}
            </p>
            <div className={styles.actions}>
              {canConnect && <>
                <div className={styles.account}>
                  <UserRound className={styles.accountIcon} size={20} aria-hidden="true" />
                  <div className={styles.accountIdentity}>
                    <span>Signed in as</span>
                    <strong>{email}</strong>
                  </div>
                </div>
                <button type="button" className={styles.primary} disabled={!!busy}
                  aria-busy={busy === "connect"} onClick={() => void connect()}>
                    {busy === "connect" ? "Connecting…" : "Connect extension"}
                </button>
              </>}
              <button type="button" className={canConnect ? styles.secondary : styles.google}
                disabled={!!busy} aria-busy={busy === "google"} onClick={() => void signInWithGoogle()}>
                {!canConnect && <GoogleMark />}
                {canConnect ? busy === "google" ? "Opening Google…" : "Use another account" : "Sign in with Google"}
                {!canConnect && busy === "google" && (
                  <svg className={styles.googleLoading} width={16} height={16} viewBox="0 0 20 20" aria-hidden="true">
                    <g>
                      <circle cx="10" cy="10" r="8" stroke="var(--google-red)" strokeDashoffset="0" />
                      <circle cx="10" cy="10" r="8" stroke="var(--google-blue)" strokeDashoffset="-12.57" />
                      <circle cx="10" cy="10" r="8" stroke="var(--google-green)" strokeDashoffset="-25.13" />
                      <circle cx="10" cy="10" r="8" stroke="var(--google-yellow)" strokeDashoffset="-37.7" />
                    </g>
                  </svg>
                )}
              </button>
              {busy === "google" && !canConnect && <p className={styles.status} role="status">Opening Google sign-in…</p>}
            </div>
          </>
        )}
        {error && <p className={styles.error} role="alert">{error}</p>}
      </section>
    </main>
  );
}
