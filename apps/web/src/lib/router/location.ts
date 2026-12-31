/**
 * Browser location as a tiny external store: no router library.
 *
 * `navigate` pushes or replaces history and notifies subscribers;
 * `useHref` re-renders on any change (including back/forward).
 */
import { useMemo, useSyncExternalStore } from "react";

type Listener = () => void;

const listeners = new Set<Listener>();
let refreshEpoch = 0;
const refreshListeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener();
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", emit);
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): string {
  return window.location.pathname + window.location.search;
}

export type NavigateOptions = { replace?: boolean; scroll?: boolean };

export function navigate(href: string, options: NavigateOptions = {}): void {
  const url = new URL(href, window.location.href);
  if (url.origin !== window.location.origin) {
    if (options.replace) window.location.replace(url.href);
    else window.location.assign(url.href);
    return;
  }
  const next = url.pathname + url.search + url.hash;
  if (options.replace) window.history.replaceState(null, "", next);
  else window.history.pushState(null, "", next);
  emit();
  if (options.scroll !== false && !url.hash) window.scrollTo(0, 0);
}

/** Path plus query of the current location. */
export function useHref(): string {
  return useSyncExternalStore(subscribe, snapshot, () => "/");
}

/** Full pathname, locale prefix included. */
export function useRawPathname(): string {
  return useHref().split("?")[0] || "/";
}

export function useSearchParams(): URLSearchParams {
  const href = useHref();
  const query = href.includes("?") ? href.slice(href.indexOf("?")) : "";
  return useMemo(() => new URLSearchParams(query), [query]);
}

/** Ask every mounted data loader to fetch again (the SPA `router.refresh()`). */
export function refreshData(): void {
  refreshEpoch += 1;
  for (const listener of refreshListeners) listener();
}

function subscribeRefresh(listener: Listener): () => void {
  refreshListeners.add(listener);
  return () => refreshListeners.delete(listener);
}

export function useRefreshEpoch(): number {
  return useSyncExternalStore(
    subscribeRefresh,
    () => refreshEpoch,
    () => 0,
  );
}
