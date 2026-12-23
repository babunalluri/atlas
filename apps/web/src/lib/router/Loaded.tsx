import { useEffect, useRef, useState, type ReactNode } from "react";

import { useAgentOsToken } from "@/lib/auth/token";
import { navigate, useRefreshEpoch } from "@/lib/router/location";
import { isNotFound, isRedirect, NotFoundSignal } from "@/lib/router/signals";

type LoadState<T> =
  | { status: "loading" }
  | { status: "ready"; data: T }
  | { status: "error"; error: unknown };

/**
 * Load data for a screen, then render it.
 *
 * `load` receives a bearer token unless `auth` is false. It may call
 * `notFound()` or `redirect()`; other errors show a retry message. Loads run
 * again when `deps` change or something calls `router.refresh()`.
 */
export function useLoaded<T>(
  load: (token: string) => Promise<T>,
  { deps = [], auth = true }: { deps?: unknown[]; auth?: boolean } = {},
): LoadState<T> & { reload: () => void } {
  const { getAccessToken, isLoaded } = useAgentOsToken();
  const epoch = useRefreshEpoch();
  const [state, setState] = useState<LoadState<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (auth && !isLoaded) return;
    let cancelled = false;
    void (async () => {
      try {
        const token = auth ? await getAccessToken() : "";
        const data = await loadRef.current(token);
        if (!cancelled) setState({ status: "ready", data });
      } catch (error) {
        if (!cancelled) setState({ status: "error", error });
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth, isLoaded, getAccessToken, epoch, attempt, ...deps]);

  return { ...state, reload: () => setAttempt((value) => value + 1) };
}

export function Loaded<T>({
  load,
  deps,
  auth,
  fallback = null,
  children,
}: {
  load: (token: string) => Promise<T>;
  deps?: unknown[];
  auth?: boolean;
  fallback?: ReactNode;
  children: (data: T) => ReactNode;
}) {
  const state = useLoaded(load, { deps, auth });
  const redirectHref =
    state.status === "error" && isRedirect(state.error) ? state.error.href : null;

  useEffect(() => {
    if (redirectHref) navigate(redirectHref, { replace: true });
  }, [redirectHref]);

  if (state.status === "loading" || redirectHref) return <>{fallback}</>;
  if (state.status === "error") {
    // Let the route boundary show the not-found page.
    if (isNotFound(state.error)) throw new NotFoundSignal();
    const message =
      state.error instanceof Error ? state.error.message : "Could not load this page";
    return (
      <div className="mx-auto max-w-xl px-6 py-16 text-center">
        <p className="text-sm text-ink">{message}</p>
        <button
          type="button"
          className="mt-4 rounded-md border border-line px-3 py-1.5 text-sm"
          onClick={state.reload}
        >
          Try again
        </button>
      </div>
    );
  }
  return <>{children(state.data)}</>;
}
