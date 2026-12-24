import { useLocale, useTranslations } from "use-intl";
import { useEffect, useState } from "react";

import { AdminFormDialog } from "@/components/ui/AdminFormDialog";
import { Button } from "@/components/ui/Button";
import { Input, Label } from "@/components/ui/Field";
import { EyeIcon, EyeOffIcon, SignInIcon } from "@/components/ui/icons";
import { getOnboardingStatus, getWorkspaceInfo } from "@/lib/api/admin";
import type { AtlasClientSession } from "@/lib/auth/auth-session";
import {
  fetchAuthConfig,
  requestPasswordReset,
  SignInError,
  signInWithPassword,
  signInWithProvider,
} from "@/lib/auth/session";
import { ssoOptions } from "@/lib/api/organizations";
import { apiUrl } from "@/lib/env";
import { navigate } from "@/lib/router";
import {
  localePrefixedPath,
  resolvePostLoginHref,
} from "@/lib/auth/post-login";

/** Where a freshly signed-in person lands: the callback, their admin, or their workspace. */
export async function destinationAfterSignIn(
  session: AtlasClientSession,
  callbackUrl: string,
): Promise<string> {
  return resolvePostLoginHref({
    accessToken: session.accessToken ?? "",
    orgRole: session.orgRole,
    callbackUrl,
    loadWorkspace: async () => {
      const [status, workspace] = await Promise.all([
        getOnboardingStatus(session.accessToken ?? "").catch(() => null),
        getWorkspaceInfo(session.accessToken ?? ""),
      ]);
      return {
        slug: workspace.slug || status?.tenant_slug || null,
        can_administer: workspace.can_administer,
        can_support: workspace.can_support,
        can_build: workspace.can_build,
        role: workspace.role ?? null,
      };
    },
  });
}

/** `?error=` values the API uses when Google or Microsoft sign-in fails. */
export type SignInFailure = "oauth" | "no_account" | "sso";

export function SignInDialog({
  callbackUrl,
  initialError = null,
  onClose,
}: {
  callbackUrl: string;
  initialError?: SignInFailure | null;
  onClose: () => void;
}) {
  const t = useTranslations("auth");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(() =>
    initialError === "no_account"
      ? t("ssoNoAccount")
      : initialError === "oauth" || initialError === "sso"
        ? t("ssoFailed")
        : null,
  );
  const [providers, setProviders] = useState<string[]>([]);
  const [mode, setMode] = useState<"signIn" | "forgot" | "sent" | "sso">("signIn");
  const [org, setOrg] = useState("");
  const [orgSso, setOrgSso] = useState<{ oidc: boolean; saml: boolean } | null>(null);
  const [resetEmail, setResetEmail] = useState("");

  useEffect(() => {
    let cancelled = false;
    void fetchAuthConfig().then((config) => {
      if (!cancelled) setProviders(config.providers);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const session = await signInWithPassword(username, password);
      const dest = await destinationAfterSignIn(session, callbackUrl);
      onClose();
      navigate(localePrefixedPath(locale, dest));
    } catch (reason) {
      setError(
        reason instanceof SignInError && reason.code !== "invalid_credentials"
          ? t(reason.code === "rate_limited" ? "signInRateLimited" : "signInUnavailable")
          : t("invalidCredentials"),
      );
      setBusy(false);
    }
  }

  async function sendReset() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await requestPasswordReset(resetEmail.trim());
      setMode("sent");
    } catch (reason) {
      setError(
        t(
          reason instanceof SignInError && reason.code === "rate_limited"
            ? "signInRateLimited"
            : "signInUnavailable",
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  function showForgot() {
    setResetEmail(username.includes("@") ? username.trim() : "");
    setError(null);
    setMode("forgot");
  }

  function backToSignIn() {
    setError(null);
    setMode("signIn");
  }

  function ssoTarget(): string {
    return callbackUrl ? localePrefixedPath(locale, callbackUrl) : `/${locale}`;
  }

  async function findSso() {
    if (busy || !org.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const found = await ssoOptions(org);
      if (!found.oidc && !found.saml) setError(t("ssoNotOffered"));
      else if (found.oidc && !found.saml) startOrgSso("oidc");
      else if (found.saml && !found.oidc) startOrgSso("saml");
      else setOrgSso(found);
    } catch {
      setError(t("signInUnavailable"));
    } finally {
      setBusy(false);
    }
  }

  function startOrgSso(kind: "oidc" | "saml") {
    const slug = encodeURIComponent(org.trim().toLowerCase());
    const query = new URLSearchParams({ return_to: ssoTarget() }).toString();
    const path = kind === "oidc" ? `/auth/org/${slug}/oidc/start` : `/auth/saml/${slug}/login`;
    window.location.assign(`${apiUrl()}${path}?${query}`);
  }

  function continueWith(provider: string) {
    const target = callbackUrl
      ? localePrefixedPath(locale, callbackUrl)
      : `/${locale}`;
    signInWithProvider(provider, target);
  }

  if (mode === "sso") {
    return (
      <AdminFormDialog
        title={t("singleSignOn")}
        titleId="atlas-sign-in-title"
        onClose={onClose}
        showCloseButton
      >
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void findSso();
          }}
        >
          <div>
            <Label htmlFor="atlas-sso-org">{t("ssoOrgLabel")}</Label>
            <Input
              id="atlas-sso-org"
              autoFocus
              value={org}
              placeholder="acme"
              onChange={(event) => {
                setOrg(event.target.value);
                setOrgSso(null);
              }}
            />
            <p className="mt-1 text-xs text-slate-muted">{t("ssoOrgHint")}</p>
          </div>
          {orgSso ? (
            <div className="space-y-2">
              <Button type="button" variant="secondary" className="w-full" onClick={() => startOrgSso("oidc")}>
                {t("ssoWithOidc")}
              </Button>
              <Button type="button" variant="secondary" className="w-full" onClick={() => startOrgSso("saml")}>
                {t("ssoWithSaml")}
              </Button>
            </div>
          ) : null}
          {error ? <p className="text-sm text-rose">{error}</p> : null}
          {orgSso ? null : (
            <Button type="submit" variant="accent" className="w-full" disabled={busy || !org.trim()}>
              {t("ssoContinue")}
            </Button>
          )}
          <button
            type="button"
            className="w-full text-center text-sm text-teal hover:text-teal-bright"
            onClick={backToSignIn}
          >
            {t("backToSignIn")}
          </button>
        </form>
      </AdminFormDialog>
    );
  }

  if (mode !== "signIn") {
    return (
      <AdminFormDialog
        title={t("resetPasswordTitle")}
        titleId="atlas-sign-in-title"
        onClose={onClose}
        showCloseButton
      >
        {mode === "sent" ? (
          <div className="space-y-4">
            <p className="text-sm text-ink" role="status">
              {t("resetLinkSent")}
            </p>
            <Button type="button" variant="secondary" className="w-full" onClick={backToSignIn}>
              {t("backToSignIn")}
            </Button>
          </div>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void sendReset();
            }}
          >
            <p className="text-sm text-slate-muted">{t("resetPasswordHint")}</p>
            <div>
              <Label htmlFor="atlas-reset-email">{t("email")}</Label>
              <Input
                id="atlas-reset-email"
                name="email"
                type="email"
                autoComplete="email"
                autoFocus
                value={resetEmail}
                onChange={(event) => setResetEmail(event.target.value)}
              />
            </div>
            {error ? <p className="text-sm text-rose">{error}</p> : null}
            <Button
              type="submit"
              variant="accent"
              className="w-full"
              disabled={busy || !resetEmail.includes("@")}
            >
              {busy ? t("sending") : t("sendResetLink")}
            </Button>
            <button
              type="button"
              className="w-full text-center text-sm text-teal hover:text-teal-bright"
              onClick={backToSignIn}
            >
              {t("backToSignIn")}
            </button>
          </form>
        )}
      </AdminFormDialog>
    );
  }

  return (
    <AdminFormDialog
      title={t("signInAccountTitle")}
      titleId="atlas-sign-in-title"
      onClose={onClose}
      showCloseButton
    >
      {providers.length ? (
        <div className="mb-4 space-y-2">
          {providers.map((provider) => (
            <Button
              key={provider}
              type="button"
              variant="secondary"
              className="w-full"
              onClick={() => continueWith(provider)}
            >
              {provider === "google"
                ? t("continueWithGoogle")
                : provider === "microsoft"
                  ? t("continueWithMicrosoft")
                  : t("continueWithProvider", { provider })}
            </Button>
          ))}
          <p className="pt-1 text-center text-xs uppercase tracking-wide text-slate-muted">
            {t("orUsePassword")}
          </p>
        </div>
      ) : null}
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div>
          <Label htmlFor="atlas-sign-in-username">{t("usernameOrEmail")}</Label>
          <Input
            id="atlas-sign-in-username"
            name="username"
            type="text"
            autoComplete="username"
            autoFocus
            value={username}
            onChange={(event) => setUsername(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="atlas-sign-in-password">{t("password")}</Label>
          <div className="relative">
            <Input
              id="atlas-sign-in-password"
              name="password"
              type={showPassword ? "text" : "password"}
              autoComplete="current-password"
              className="pr-10"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <button
              type="button"
              className="absolute inset-y-0 right-0 flex items-center px-3 text-slate-muted hover:text-ink"
              onClick={() => setShowPassword((current) => !current)}
              aria-label={showPassword ? t("hidePassword") : t("showPassword")}
            >
              {showPassword ? <EyeOffIcon /> : <EyeIcon />}
            </button>
          </div>
        </div>
        <div className="flex justify-between">
          <button
            type="button"
            className="text-sm text-teal hover:text-teal-bright"
            onClick={() => {
              setError(null);
              setMode("sso");
            }}
          >
            {t("singleSignOn")}
          </button>
          <button
            type="button"
            className="text-sm text-teal hover:text-teal-bright"
            onClick={showForgot}
          >
            {t("forgotPassword")}
          </button>
        </div>
        {error ? <p className="text-sm text-rose">{error}</p> : null}
        <Button
          type="submit"
          variant="accent"
          className="w-full"
          icon={<SignInIcon />}
          disabled={busy || !username.trim() || !password}
        >
          {busy ? t("signingIn") : tCommon("signIn")}
        </Button>
      </form>
    </AdminFormDialog>
  );
}
