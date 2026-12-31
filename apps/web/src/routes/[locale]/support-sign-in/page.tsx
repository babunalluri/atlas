import { useEffect, useState } from "react";

import { Button } from "@/components/ui/Button";
import { localePrefixedPath } from "@/lib/auth/post-login";
import {
  checkSupportLink,
  signInWithSupportLink,
  SignInError,
  type SupportLink,
} from "@/lib/auth/session";
import { navigate, type PageProps } from "@/lib/router";

/** The token travels in the URL fragment, so it never reaches a server log. */
function takeToken(): string {
  if (typeof window === "undefined") return "";
  const match = /(?:^|[#&])token=([^&]+)/.exec(window.location.hash);
  if (match) {
    // Drop it from the address bar and history once read.
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  return match ? decodeURIComponent(match[1]) : "";
}

type View =
  | { kind: "checking" }
  | { kind: "invalid" }
  | { kind: "ask"; link: Extract<SupportLink, { valid: true }> };

/**
 * Support Mode: a platform admin opened a one-time link. Nothing happens until they say
 * so, because signing in replaces whatever this window was signed in as (and a link
 * preview must not use the link up).
 */
export default function SupportSignInPage({ params }: PageProps<{ locale: string }>) {
  const [token] = useState(takeToken);
  const [view, setView] = useState<View>({ kind: "checking" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setView({ kind: "invalid" });
      return;
    }
    let cancelled = false;
    void checkSupportLink(token)
      .then((link) => {
        if (!cancelled) setView(link.valid ? { kind: "ask", link } : { kind: "invalid" });
      })
      .catch((reason) => {
        if (cancelled) return;
        setError(
          reason instanceof SignInError && reason.code === "rate_limited"
            ? "Too many tries. Wait a minute and reload."
            : "Sign-in is unavailable right now.",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function go() {
    setBusy(true);
    setError(null);
    try {
      const where = await signInWithSupportLink(token);
      if (where === null) {
        setView({ kind: "invalid" });
        setBusy(false);
        return;
      }
      navigate(localePrefixedPath(params.locale, where), { replace: true });
    } catch {
      setError("Sign-in is unavailable right now.");
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 px-6">
      <div>
        <p className="text-sm font-medium text-accent">Atlas · Support Mode</p>
        <h1 className="mt-2 font-display text-3xl text-ink">Sign in for support</h1>
      </div>
      {view.kind === "checking" ? (
        error ? (
          <p className="text-sm text-rose">{error}</p>
        ) : (
          <p className="text-sm text-slate-muted">Checking the link…</p>
        )
      ) : null}
      {view.kind === "invalid" ? (
        <div className="space-y-3">
          <p className="text-sm text-ink">
            This support link has expired or was already used. Make a new one on the Support Mode
            page.
          </p>
          <a href={`/${params.locale}`} className="text-sm text-teal hover:text-teal-bright">
            Go to Atlas
          </a>
        </div>
      ) : null}
      {view.kind === "ask" ? (
        <div className="space-y-4">
          <p className="text-sm text-ink">
            Sign in as <strong>{view.link.name}</strong> ({view.link.email}) in{" "}
            <strong>{view.link.org}</strong>, and open the{" "}
            {view.link.target === "admin" ? "admin console" : "workspace"}.
          </p>
          <ul className="list-disc space-y-1 pl-5 text-sm text-slate-muted">
            <li>You act as this person and see what they see. Everything is audited.</li>
            <li>The session ends within an hour. The person and the organization can see it.</li>
            <li>
              It replaces any sign-in in this window, so use a private (incognito) window. The link
              works once.
            </li>
          </ul>
          <p className="text-xs text-slate-muted">Link made by {view.link.by}.</p>
          {error ? (
            <p role="alert" className="text-sm text-rose">
              {error}
            </p>
          ) : null}
          <Button variant="accent" disabled={busy} onClick={() => void go()}>
            {busy ? "Signing in…" : `Continue as ${view.link.name}`}
          </Button>
        </div>
      ) : null}
    </main>
  );
}
