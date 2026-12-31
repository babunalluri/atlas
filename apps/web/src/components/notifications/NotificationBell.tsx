import { useTranslations } from "use-intl";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Badge } from "@/components/ui/Badge";
import { useRouter } from "@/i18n/navigation";
import {
  deleteMyNotification,
  getMyUnreadCount,
  listMyNotifications,
  markAllRead,
  markRead,
  notificationTarget,
  typeTone,
  type AppNotification,
} from "@/lib/api/notifications";
import { useAgentOsToken } from "@/lib/auth/token";
import {
  currentPushState,
  disablePush,
  enablePush,
  type PushState,
} from "@/lib/push";
import { cn, formatRelative } from "@/lib/utils";

/** Fired to open one of the member's activities in their traces panel. */
export const OPEN_ACTIVITY_EVENT = "atlas:open-activity";
const POLL_MS = 60_000;

function BellGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      className={className}
      aria-hidden
    >
      <path d="M6 9a6 6 0 0 1 12 0c0 7 3 7 3 7H3s3 0 3-7" />
      <path d="M10 19a2 2 0 0 0 4 0" />
    </svg>
  );
}

function CopyGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      className={className}
      aria-hidden
    >
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function CloseGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      className={className}
      aria-hidden
    >
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

const ICON_BUTTON =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-line text-slate-muted transition hover:border-line-strong hover:bg-raised/80 hover:text-ink";

/**
 * Inbox bell. Polls the unread count every minute and whenever the tab comes back.
 * `surface` decides where an activity opens: the admin console or the member's traces.
 */
export function NotificationBell({
  className,
  surface = "workspace",
}: {
  className?: string;
  surface?: "admin" | "workspace";
}) {
  const t = useTranslations("common.notifications");
  const router = useRouter();
  const { getAccessToken, isLoaded, isSignedIn } = useAgentOsToken();
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [items, setItems] = useState<AppNotification[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [push, setPush] = useState<PushState | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(
    null,
  );
  const copiedTimerRef = useRef<number | null>(null);
  const ready = isLoaded && isSignedIn;

  const refreshCount = useCallback(async () => {
    if (!ready) return;
    try {
      setUnread(await getMyUnreadCount(await getAccessToken()));
    } catch {
      // The bell is best-effort; ignore auth races on first paint.
    }
  }, [getAccessToken, ready]);

  const refreshList = useCallback(async () => {
    if (!ready) return;
    setLoading(true);
    setError(null);
    try {
      const token = await getAccessToken();
      const [rows, count] = await Promise.all([
        listMyNotifications(token, { limit: 30 }),
        getMyUnreadCount(token),
      ]);
      setItems(rows);
      setUnread(count);
    } catch {
      setError(t("loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [getAccessToken, ready, t]);

  useEffect(() => {
    if (!ready) return;
    void refreshCount();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshCount();
    }, POLL_MS);
    function onVisible() {
      if (document.visibilityState === "visible") void refreshCount();
    }
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ready, refreshCount]);

  useEffect(() => {
    if (!open) return;
    void refreshList();
    void (async () => {
      try {
        setPush(await currentPushState(await getAccessToken()));
      } catch {
        setPush("unsupported");
      }
    })();
  }, [getAccessToken, open, refreshList]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node;
      if (
        !rootRef.current?.contains(target) &&
        !panelRef.current?.contains(target)
      )
        setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // The panel lives in a portal (headers animate, which traps z-index), pinned under the bell.
  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const rect = rootRef.current?.getBoundingClientRect();
      if (rect)
        setAnchor({
          top: rect.bottom + 8,
          right: Math.max(8, window.innerWidth - rect.right),
        });
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(
    () => () => {
      if (copiedTimerRef.current != null)
        window.clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  if (!ready) return null;

  async function copyNotification(item: AppNotification) {
    try {
      await navigator.clipboard.writeText(
        item.body.trim() || item.title.trim(),
      );
      setCopiedId(item.id);
      if (copiedTimerRef.current != null)
        window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedId((current) => (current === item.id ? null : current));
      }, 2000);
    } catch {
      setError(t("copyFailed"));
    }
  }

  async function onOpen(item: AppNotification) {
    if (!item.read_at) {
      try {
        const updated = await markRead(await getAccessToken(), item.id);
        setItems((current) =>
          current.map((row) => (row.id === item.id ? updated : row)),
        );
        setUnread((count) => Math.max(0, count - 1));
      } catch {
        setError(t("updateFailed"));
      }
    }
    const target = notificationTarget(item, surface);
    if (!target) return;
    setOpen(false);
    if (target.kind === "path") {
      router.push(target.path);
    } else {
      window.dispatchEvent(
        new CustomEvent(OPEN_ACTIVITY_EVENT, { detail: { id: target.id } }),
      );
    }
  }

  async function onDelete(item: AppNotification) {
    try {
      await deleteMyNotification(await getAccessToken(), item.id);
      setItems((current) => current.filter((row) => row.id !== item.id));
      if (!item.read_at) setUnread((count) => Math.max(0, count - 1));
    } catch {
      setError(t("updateFailed"));
    }
  }

  async function onReadAll() {
    try {
      await markAllRead(await getAccessToken());
      const now = new Date().toISOString();
      setItems((current) =>
        current.map((row) => ({ ...row, read_at: row.read_at ?? now })),
      );
      setUnread(0);
    } catch {
      setError(t("updateFailed"));
    }
  }

  async function togglePush() {
    setPushBusy(true);
    try {
      const token = await getAccessToken();
      setPush(
        push === "on" ? await disablePush(token) : await enablePush(token),
      );
    } catch {
      setError(t("device.failed"));
    } finally {
      setPushBusy(false);
    }
  }

  const pushHint =
    push === "denied"
      ? t("device.denied")
      : push === "unsupported"
        ? t("device.unsupported")
        : push === "disabled"
          ? t("device.disabled")
          : null;

  return (
    <div ref={rootRef} className={cn("relative", className)}>
      <button
        type="button"
        aria-label={
          unread > 0 ? t("labelUnread", { count: unread }) : t("label")
        }
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="relative inline-flex size-8 items-center justify-center rounded-md border border-line bg-raised/70 text-slate-muted transition hover:border-line-strong hover:text-ink"
      >
        <BellGlyph className="size-4" />
        {unread > 0 ? (
          <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-teal px-1 text-[10px] font-semibold text-canvas">
            {unread > 99 ? "99+" : unread}
          </span>
        ) : null}
      </button>

      {open && anchor
        ? createPortal(
            <div
              ref={panelRef}
              role="dialog"
              aria-label={t("inbox")}
              style={{ top: anchor.top, right: anchor.right }}
              className="fixed z-[60] w-[min(24rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-line bg-canvas shadow-lg"
            >
              <div className="flex items-center justify-between border-b border-line px-3 py-2">
                <p className="text-xs font-semibold uppercase tracking-[0.12em] text-slate-muted">
                  {t("inbox")}
                </p>
                {unread > 0 ? (
                  <button
                    type="button"
                    onClick={() => void onReadAll()}
                    className="text-[11px] font-medium text-teal hover:underline"
                  >
                    {t("markAllRead")}
                  </button>
                ) : null}
              </div>
              <div className="max-h-96 overflow-y-auto">
                {loading && items.length === 0 ? (
                  <p className="px-3 py-6 text-center text-sm text-slate-muted">
                    {t("loading")}
                  </p>
                ) : items.length === 0 && !error ? (
                  <p className="px-3 py-6 text-center text-sm text-slate-muted">
                    {t("empty")}
                  </p>
                ) : (
                  <ul className="divide-y divide-line/70">
                    {items.map((item) => {
                      const unreadItem = !item.read_at;
                      const target = notificationTarget(item, surface);
                      const copied = copiedId === item.id;
                      return (
                        <li key={item.id}>
                          <div
                            className={cn(
                              "flex gap-2 px-3 py-2.5 transition hover:bg-mist/60",
                              unreadItem && "bg-teal/5",
                            )}
                          >
                            <button
                              type="button"
                              onClick={() => void onOpen(item)}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="flex items-start justify-between gap-2">
                                <p className="text-sm font-medium text-ink">
                                  {item.title}
                                </p>
                                {unreadItem ? (
                                  <span className="mt-1 size-1.5 shrink-0 rounded-full bg-teal" />
                                ) : null}
                              </div>
                              <p className="mt-0.5 line-clamp-3 whitespace-pre-wrap text-xs text-slate-muted">
                                {item.body}
                              </p>
                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                <Badge tone={typeTone(item.type)}>
                                  {t(`types.${item.type}`)}
                                </Badge>
                                <span className="text-[10px] uppercase tracking-[0.1em] text-slate-muted">
                                  {formatRelative(item.created_at)}
                                </span>
                                {target ? (
                                  <span className="text-[11px] font-medium text-teal">
                                    {target.kind === "activity" ||
                                    item.activity_id
                                      ? t("openActivity")
                                      : t("open")}{" "}
                                    →
                                  </span>
                                ) : null}
                              </div>
                            </button>
                            <div className="flex shrink-0 flex-col gap-1">
                              <button
                                type="button"
                                title={copied ? t("copied") : t("copy")}
                                aria-label={copied ? t("copied") : t("copy")}
                                onClick={() => void copyNotification(item)}
                                className={cn(
                                  ICON_BUTTON,
                                  copied && "border-teal/40 text-teal",
                                )}
                              >
                                <CopyGlyph className="size-3.5" />
                              </button>
                              <button
                                type="button"
                                title={t("delete")}
                                aria-label={t("delete")}
                                onClick={() => void onDelete(item)}
                                className={ICON_BUTTON}
                              >
                                <CloseGlyph className="size-3.5" />
                              </button>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {error ? (
                  <p className="px-3 py-2 text-sm text-amber">{error}</p>
                ) : null}
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-ink">
                    {t("device.title")}
                  </p>
                  <p className="text-[11px] text-slate-muted">
                    {pushHint ??
                      (push === "on" ? t("device.on") : t("device.off"))}
                  </p>
                </div>
                {push === "on" || push === "off" ? (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={push === "on"}
                    aria-label={t("device.title")}
                    disabled={pushBusy}
                    onClick={() => void togglePush()}
                    className={cn(
                      "relative h-5 w-9 shrink-0 rounded-full transition disabled:opacity-50",
                      push === "on" ? "bg-teal" : "bg-line-strong",
                    )}
                  >
                    <span
                      className={cn(
                        "absolute top-0.5 size-4 rounded-full bg-canvas shadow transition-all",
                        push === "on" ? "left-[18px]" : "left-0.5",
                      )}
                    />
                  </button>
                ) : null}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
