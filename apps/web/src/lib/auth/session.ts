/**
 * Signed-in session for the browser.
 *
 * The API owns sign-in (/auth/*): it keeps the refresh token in an httpOnly
 * cookie and hands this page a short-lived access token, which lives only in
 * memory here. `getSession()` renews it shortly before it expires.
 */
import { useSyncExternalStore } from "react";

import type {
  AtlasClientSession,
  AuthSessionStatus,
  SupportSessionInfo,
} from "@/lib/auth/auth-session";
import { apiUrl, devAuth, devIdentity } from "@/lib/env";

export type ApiSession = {
  access_token: string;
  expires_at: number;
  user: {
    id?: string | null;
    email?: string | null;
    name?: string | null;
    org_id?: string | null;
    org_role?: string | null;
    platform_admin?: boolean;
  };
  /** Only for a Support Mode session. */
  support?: { by: string; target: "user" | "admin"; ends_at: string | null };
};

type State = {
  status: AuthSessionStatus;
  data: AtlasClientSession | null;
  expiresAtMs: number;
};

const RENEW_BEFORE_MS = 60_000;
const AUTH_HEADERS = { "X-Atlas-Auth": "1" };

let state: State = { status: "loading", data: null, expiresAtMs: 0 };
const listeners = new Set<() => void>();
let inflight: Promise<AtlasClientSession | null> | null = null;
let renewTimer: ReturnType<typeof setTimeout> | null = null;

function setState(next: State): void {
  state = next;
  for (const listener of listeners) listener();
  scheduleRenewal();
}

function scheduleRenewal(): void {
  if (renewTimer) clearTimeout(renewTimer);
  renewTimer = null;
  if (typeof window === "undefined" || state.status !== "authenticated") return;
  const delay = Math.max(5_000, state.expiresAtMs - Date.now() - RENEW_BEFORE_MS);
  renewTimer = setTimeout(() => void refreshSession(), delay);
}

function toClientSession(payload: ApiSession): AtlasClientSession {
  return {
    user: {
      id: payload.user.id ?? undefined,
      name: payload.user.name ?? null,
      email: payload.user.email ?? null,
    },
    accessToken: payload.access_token,
    orgId: payload.user.org_id ?? undefined,
    orgRole: payload.user.org_role ?? undefined,
    ...(payload.support
      ? {
          support: {
            by: payload.support.by,
            target: payload.support.target,
            endsAt: payload.support.ends_at,
          },
        }
      : {}),
  };
}

function adopt(payload: ApiSession): AtlasClientSession {
  const data = toClientSession(payload);
  setState({ status: "authenticated", data, expiresAtMs: payload.expires_at * 1000 });
  return data;
}

function signedOut(): null {
  setState({ status: "unauthenticated", data: null, expiresAtMs: 0 });
  return null;
}

function devSession(): AtlasClientSession {
  const identity = devIdentity();
  return {
    user: { id: identity.userId, name: "Developer", email: null },
    accessToken: "dev-token",
    orgRole: identity.role,
  };
}

async function post(path: string, body?: unknown): Promise<Response> {
  return fetch(`${apiUrl()}/auth/${path}`, {
    method: "POST",
    credentials: "include",
    headers: body
      ? { ...AUTH_HEADERS, "Content-Type": "application/json" }
      : AUTH_HEADERS,
    body: body ? JSON.stringify(body) : undefined,
  });
}

/**
 * Embedded in a host app: the page never uses this browser's own refresh cookie. It signs
 * in with a token the host hands over and, when the access token runs out, asks the host
 * for a fresh one (`renew`).
 */
let embedRenew: (() => Promise<ApiSession | null>) | null = null;

export function isEmbeddedSession(): boolean {
  return embedRenew !== null;
}

export function startEmbeddedSession(
  payload: ApiSession,
  renew: () => Promise<ApiSession | null>,
): AtlasClientSession {
  embedRenew = renew;
  inflight = null;
  return adopt(payload);
}

/** Sign in for the embedded workspace with a token from the host. */
export async function embedSignIn(
  org: string,
  token: string,
  kind: "token" | "id_token" = "token",
): Promise<ApiSession> {
  const response = await fetch(`${apiUrl()}/auth/embed/${encodeURIComponent(org)}/sign-in`, {
    method: "POST",
    headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({ token, kind }),
  });
  if (response.status === 403) throw new SignInError("invalid_credentials");
  if (response.status === 429) throw new SignInError("rate_limited");
  if (!response.ok) throw new SignInError("unavailable");
  return (await response.json()) as ApiSession;
}

export type EmbedConfig = {
  org: string;
  name: string;
  allowed_origins: string[];
  token_signin: boolean;
  id_token_signin: boolean;
};

export async function fetchEmbedConfig(org: string): Promise<EmbedConfig | null> {
  try {
    const response = await fetch(`${apiUrl()}/auth/embed/${encodeURIComponent(org)}/config`);
    return response.ok ? ((await response.json()) as EmbedConfig) : null;
  } catch {
    return null;
  }
}

async function renewEmbedded(): Promise<AtlasClientSession | null> {
  const renew = embedRenew;
  if (!renew) return null;
  try {
    const payload = await renew();
    return payload ? adopt(payload) : signedOut();
  } catch {
    return signedOut();
  }
}

/** Trade the refresh cookie for a new access token. */
export async function refreshSession(): Promise<AtlasClientSession | null> {
  if (embedRenew) {
    if (inflight) return inflight;
    inflight = renewEmbedded().finally(() => {
      inflight = null;
    });
    return inflight;
  }
  if (devAuth()) {
    const data = devSession();
    setState({ status: "authenticated", data, expiresAtMs: Date.now() + 3_600_000 });
    return data;
  }
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const response = await post("refresh");
      // Embedded meanwhile: the browser's own session must not replace the host's sign-in.
      if (embedRenew) return state.data;
      if (response.status === 401) return signedOut();
      if (!response.ok) {
        // API unreachable: keep what we have so a blip does not sign people out.
        if (state.status === "loading") return signedOut();
        return state.data;
      }
      return adopt((await response.json()) as ApiSession);
    } catch {
      if (state.status === "loading") return signedOut();
      return state.data;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** The current session, renewed first when the access token is about to expire. */
export async function getSession(): Promise<AtlasClientSession | null> {
  if (
    state.status === "authenticated" &&
    state.expiresAtMs - Date.now() > RENEW_BEFORE_MS
  ) {
    return state.data;
  }
  if (state.status === "unauthenticated") return null;
  return refreshSession();
}

export class SignInError extends Error {
  readonly code: "invalid_credentials" | "unavailable" | "rate_limited";

  constructor(code: SignInError["code"]) {
    super(code);
    this.name = "SignInError";
    this.code = code;
  }
}

export async function signInWithPassword(
  username: string,
  password: string,
): Promise<AtlasClientSession> {
  let response: Response;
  try {
    response = await post("login", { username, password });
  } catch {
    throw new SignInError("unavailable");
  }
  if (response.status === 401) throw new SignInError("invalid_credentials");
  if (response.status === 429) throw new SignInError("rate_limited");
  if (!response.ok) throw new SignInError("unavailable");
  return adopt((await response.json()) as ApiSession);
}

/**
 * Leave for Google or Microsoft; the API checks who came back and returns the
 * browser to `returnTo` once signed in (or to `/?signin=1&error=…`).
 */
export function signInWithProvider(provider: string, returnTo: string): void {
  const query = new URLSearchParams({ provider, return_to: returnTo });
  window.location.assign(`${apiUrl()}/auth/oidc/start?${query.toString()}`);
}

/** Ask for a reset link. The API answers the same whether or not the account exists. */
export async function requestPasswordReset(email: string): Promise<void> {
  let response: Response;
  try {
    response = await post("password/forgot", { email });
  } catch {
    throw new SignInError("unavailable");
  }
  if (response.status === 429) throw new SignInError("rate_limited");
  if (!response.ok) throw new SignInError("unavailable");
}

export type PasswordLink =
  | { valid: true; purpose: "reset_password" | "invite"; email: string }
  | { valid: false };

/** Is a reset or invite link still usable? */
export async function checkPasswordLink(token: string): Promise<PasswordLink> {
  const response = await post("password/check", { token });
  if (!response.ok) throw new SignInError("unavailable");
  return (await response.json()) as PasswordLink;
}

export class PasswordLinkError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "PasswordLinkError";
    this.status = status;
  }
}

/** Set a password from a link. Returns the account email, for signing in next. */
export async function setPasswordFromLink(
  token: string,
  password: string,
  passwordConfirm: string,
): Promise<string> {
  const response = await post("password/reset", {
    token,
    password,
    password_confirm: passwordConfirm,
  });
  const body = (await response.json().catch(() => ({}))) as {
    email?: string;
    detail?: unknown;
  };
  if (!response.ok) {
    const detail = typeof body.detail === "string" ? body.detail : "";
    throw new PasswordLinkError(detail, response.status);
  }
  return body.email ?? "";
}

export type SupportLink =
  | {
      valid: true;
      email: string;
      name: string;
      org: string;
      target: "user" | "admin";
      by: string;
    }
  | { valid: false };

/** Whom a Support Mode link signs in as, without using it. */
export async function checkSupportLink(token: string): Promise<SupportLink> {
  const response = await post("support/check", { token });
  if (response.status === 429) throw new SignInError("rate_limited");
  if (!response.ok) throw new SignInError("unavailable");
  return (await response.json()) as SupportLink;
}

/**
 * Use a Support Mode link: this window is then signed in as its person (replacing any
 * sign-in it had). Returns where to go: "/" or "/admin". Null when the link is used up.
 */
export async function signInWithSupportLink(token: string): Promise<string | null> {
  let response: Response;
  try {
    response = await post("support/sign-in", { token });
  } catch {
    throw new SignInError("unavailable");
  }
  if (response.status === 410) return null;
  if (response.status === 429) throw new SignInError("rate_limited");
  if (!response.ok) throw new SignInError("unavailable");
  const body = (await response.json()) as ApiSession & { go?: string };
  embedRenew = null;
  adopt(body);
  return body.go === "/admin" ? "/admin" : "/";
}

export type SignedInDevice = {
  id: string;
  method: string;
  user_agent: string | null;
  ip: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  current: boolean;
  /** A platform admin signed in as you through Support Mode. */
  support_by?: string | null;
};

async function authed(path: string, method = "GET"): Promise<Response> {
  const session = await getSession();
  return fetch(`${apiUrl()}/auth/${path}`, {
    method,
    credentials: "include",
    headers: { ...AUTH_HEADERS, Authorization: `Bearer ${session?.accessToken ?? ""}` },
  });
}

/** Devices signed in to this account. */
export async function listSignedInDevices(): Promise<SignedInDevice[]> {
  const response = await authed("sessions");
  if (!response.ok) throw new SignInError("unavailable");
  return (await response.json()) as SignedInDevice[];
}

export async function signOutDevice(id: string): Promise<void> {
  const response = await authed(`sessions/${encodeURIComponent(id)}`, "DELETE");
  if (!response.ok && response.status !== 404) throw new SignInError("unavailable");
}

export async function signOutOtherDevices(): Promise<void> {
  const response = await authed("sessions/revoke-others", "POST");
  if (!response.ok) throw new SignInError("unavailable");
}

export async function signOut(): Promise<void> {
  if (embedRenew) {
    // Embedded: this browser's own Atlas session (if any) is none of our business.
    embedRenew = null;
    signedOut();
    return;
  }
  try {
    await post("logout");
  } catch {
    // The session is dropped locally either way.
  }
  signedOut();
}

export type AuthConfig = { password: boolean; providers: string[]; password_reset?: boolean };

export async function fetchAuthConfig(): Promise<AuthConfig> {
  try {
    const response = await fetch(`${apiUrl()}/auth/config`);
    if (response.ok) return (await response.json()) as AuthConfig;
  } catch {
    // fall through
  }
  return { password: true, providers: [] };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (state.status === "loading" && !inflight) void refreshSession();
  return () => listeners.delete(listener);
}

function snapshot(): State {
  return state;
}

/** Listen without starting a sign-in check (pages that never asked for one stay quiet). */
function listen(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The Support Mode details of the signed-in session, if it is one. */
export function useSupportSession(): SupportSessionInfo | null {
  const current = useSyncExternalStore(listen, snapshot, snapshot);
  return current.status === "authenticated" ? (current.data?.support ?? null) : null;
}

/** Same shape as the old Auth.js hook: `{ data, status }`. */
export function useSession(): { data: AtlasClientSession | null; status: AuthSessionStatus } {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  return { data: current.data, status: current.status };
}

/** Treat the access token as expired, e.g. after the API answered 401. */
export function expireAccessToken(): void {
  if (state.status === "authenticated") state = { ...state, expiresAtMs: 0 };
  inflight = null;
}

/** Tests only. */
export function resetSessionForTests(): void {
  embedRenew = null;
  if (renewTimer) clearTimeout(renewTimer);
  renewTimer = null;
  inflight = null;
  state = { status: "loading", data: null, expiresAtMs: 0 };
}
