import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";

import { destinationAfterSignIn } from "@/components/auth/SignInDialog";
import { Button } from "@/components/ui/Button";
import { Input, Label } from "@/components/ui/Field";
import { localePrefixedPath } from "@/lib/auth/post-login";
import {
  checkPasswordLink,
  PasswordLinkError,
  setPasswordFromLink,
  signInWithPassword,
  type PasswordLink,
} from "@/lib/auth/session";
import { navigate, type PageProps } from "@/lib/router";

const MIN_PASSWORD = 8;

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
  | { kind: "form"; link: Extract<PasswordLink, { valid: true }> }
  | { kind: "done" };

export default function ResetPasswordPage({ params, searchParams }: PageProps<{ locale: string }>) {
  const t = useTranslations("auth");
  const invite = searchParams.get("invite") === "1";
  const [token] = useState(takeToken);
  const [view, setView] = useState<View>({ kind: "checking" });
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setView({ kind: "invalid" });
      return;
    }
    let cancelled = false;
    void checkPasswordLink(token)
      .then((link) => {
        if (!cancelled) setView(link.valid ? { kind: "form", link } : { kind: "invalid" });
      })
      .catch(() => {
        if (!cancelled) setError(t("signInUnavailable"));
      });
    return () => {
      cancelled = true;
    };
  }, [token, t]);

  async function submit() {
    if (busy || view.kind !== "form") return;
    if (password.trim().length < MIN_PASSWORD) {
      setError(t("passwordTooShort", { count: MIN_PASSWORD }));
      return;
    }
    if (password.trim() !== confirm.trim()) {
      setError(t("passwordsDoNotMatch"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const email = await setPasswordFromLink(token, password, confirm);
      try {
        const session = await signInWithPassword(email || view.link.email, password);
        const dest = await destinationAfterSignIn(session, "");
        navigate(localePrefixedPath(params.locale, dest));
      } catch {
        setView({ kind: "done" });
      }
    } catch (reason) {
      if (reason instanceof PasswordLinkError && reason.status === 410) {
        setView({ kind: "invalid" });
      } else {
        setError(
          reason instanceof PasswordLinkError && reason.status === 400 && reason.message
            ? reason.message
            : t("signInUnavailable"),
        );
      }
      setBusy(false);
    }
  }

  const title = invite ? t("acceptInviteTitle") : t("resetPasswordTitle");

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 px-6">
      <div>
        <p className="text-sm font-medium text-accent">Atlas</p>
        <h1 className="mt-2 font-display text-3xl text-ink">{title}</h1>
      </div>
      {view.kind === "checking" ? (
        error ? (
          <p className="text-sm text-rose">{error}</p>
        ) : (
          <p className="text-sm text-slate-muted">{t("checkingLink")}</p>
        )
      ) : null}
      {view.kind === "invalid" ? (
        <div className="space-y-4">
          <p className="text-sm text-ink">{t("linkInvalid")}</p>
          <a href={`/${params.locale}?signin=1`} className="text-sm text-teal hover:text-teal-bright">
            {t("backToSignIn")}
          </a>
        </div>
      ) : null}
      {view.kind === "done" ? (
        <div className="space-y-4">
          <p className="text-sm text-ink" role="status">
            {t("passwordSet")}
          </p>
          <a href={`/${params.locale}?signin=1`} className="text-sm text-teal hover:text-teal-bright">
            {t("continueSignIn")}
          </a>
        </div>
      ) : null}
      {view.kind === "form" ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <p className="text-sm text-slate-muted">
            {t("choosePasswordFor", { email: view.link.email })}
          </p>
          {/* Lets password managers save the new password under the right account. */}
          <input type="hidden" name="username" autoComplete="username" value={view.link.email} />
          <div>
            <Label htmlFor="atlas-new-password" hint={t("passwordRule", { count: MIN_PASSWORD })}>
              {t("newPassword")}
            </Label>
            <Input
              id="atlas-new-password"
              type="password"
              autoComplete="new-password"
              autoFocus
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="atlas-confirm-password">{t("confirmPassword")}</Label>
            <Input
              id="atlas-confirm-password"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
            />
          </div>
          {error ? <p className="text-sm text-rose">{error}</p> : null}
          <Button
            type="submit"
            variant="accent"
            className="w-full"
            disabled={busy || !password || !confirm}
          >
            {busy ? t("saving") : t("setPassword")}
          </Button>
        </form>
      ) : null}
    </main>
  );
}
