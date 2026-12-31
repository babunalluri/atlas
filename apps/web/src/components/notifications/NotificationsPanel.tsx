import { useCallback, useEffect, useMemo, useState } from "react";

import { Link } from "@/i18n/navigation";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input, Label, Select, Textarea } from "@/components/ui/Field";
import { RefreshIcon, SendIcon, TrashIcon } from "@/components/ui/icons";
import { SearchableSelect } from "@/components/ui/SearchableSelect";
import { formatApiError } from "@/lib/agentos/client";
import { listActivities, type ActivitySummary } from "@/lib/api/activities";
import {
  BODY_MAX,
  TITLE_MAX,
  deleteNotification,
  deliveryEstimate,
  listDevices,
  listNotifications,
  removeDevice,
  sendNotification,
  typeTone,
  type NotificationPage,
  type NotificationType,
  type NotificationTypeOption,
  type PushDevice,
} from "@/lib/api/notifications";
import type { TenantUser } from "@/lib/api/types";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

type Tab = "inbox" | "send" | "devices";
type StateFilter = "all" | "unread" | "read";
const PAGE_SIZE = 25;
const COLUMNS = "md:grid-cols-[2fr_1fr_0.8fr_0.6fr]";

function Counter({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl border border-line bg-raised/40 px-4 py-3">
      <p className="th-label">{label}</p>
      <p className="mt-1 font-display text-2xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

export function NotificationsPanel({
  users,
  types,
  initialPage,
  prefillUserId = null,
}: {
  users: TenantUser[];
  types: NotificationTypeOption[];
  initialPage: NotificationPage;
  prefillUserId?: string | null;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [tab, setTab] = useState<Tab>(prefillUserId ? "send" : "inbox");
  const [counts, setCounts] = useState(initialPage.counts);
  const labels = useMemo(
    () => Object.fromEntries(types.map((type) => [type.value, type.label])) as Record<string, string>,
    [types],
  );
  const selectable = useMemo(
    () =>
      users.filter(
        (user) =>
          user.isActive && user.userId && !user.userId.startsWith("invite:") && !user.invitePending,
      ),
    [users],
  );

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Notifications</h1>
          <p className="mt-0.5 max-w-2xl text-sm text-slate-muted">
            Messages people see in their bell, and as a push on devices where they turned
            notifications on. Atlas also sends its own: finished schedules, support tickets and
            approvals.
          </p>
        </div>
        <Link href="/admin/users" className="text-xs font-medium text-slate-muted hover:text-ink">
          Manage users
        </Link>
      </header>

      <div className="grid gap-3 sm:grid-cols-3">
        <Counter label="Sent" value={counts.total} />
        <Counter label="Unread" value={counts.unread} />
        <Counter label="Devices with push" value={counts.devices} />
      </div>

      <div role="tablist" aria-label="Notifications" className="flex gap-1 border-b border-line">
        {(
          [
            ["inbox", "Notifications"],
            ["send", "Send"],
            ["devices", "Devices"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            onClick={() => setTab(value)}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition",
              tab === value
                ? "border-teal text-ink"
                : "border-transparent text-slate-muted hover:text-ink",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "inbox" ? (
        <NotificationList
          initialPage={initialPage}
          types={types}
          labels={labels}
          getAccessToken={getAccessToken}
          onCounts={setCounts}
        />
      ) : tab === "send" ? (
        <SendForm
          users={selectable}
          types={types.filter((type) => type.can_send)}
          prefillUserId={prefillUserId}
          getAccessToken={getAccessToken}
          onSent={() => setTab("inbox")}
        />
      ) : (
        <DeviceList
          getAccessToken={getAccessToken}
          onCount={(devices) => setCounts((current) => ({ ...current, devices }))}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ list

function NotificationList({
  initialPage,
  types,
  labels,
  getAccessToken,
  onCounts,
}: {
  initialPage: NotificationPage;
  types: NotificationTypeOption[];
  labels: Record<string, string>;
  getAccessToken: () => Promise<string>;
  onCounts: (counts: NotificationPage["counts"]) => void;
}) {
  const [page, setPage] = useState(initialPage);
  const [offset, setOffset] = useState(0);
  const [q, setQ] = useState("");
  const [state, setState] = useState<StateFilter>("all");
  const [type, setType] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (nextOffset: number) => {
      setLoading(true);
      try {
        const next = await listNotifications(await getAccessToken(), {
          state,
          type,
          q,
          offset: nextOffset,
          limit: PAGE_SIZE,
        });
        setPage(next);
        setOffset(nextOffset);
        onCounts(next.counts);
        setError(null);
      } catch (reason) {
        setError(formatApiError(reason, "Could not load notifications"));
      } finally {
        setLoading(false);
      }
    },
    [getAccessToken, onCounts, q, state, type],
  );

  // Filters reload from the first page (search waits for typing to pause).
  useEffect(() => {
    const timer = window.setTimeout(() => void load(0), q ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [load, q]);

  async function onDelete(id: string) {
    if (!window.confirm("Delete this notification? The person won't see it any more.")) return;
    try {
      await deleteNotification(await getAccessToken(), id);
      await load(offset);
    } catch (reason) {
      setError(formatApiError(reason, "Delete failed"));
    }
  }

  const last = Math.min(offset + PAGE_SIZE, page.total);
  return (
    <section className="table-shell rounded-xl">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
        <Input
          aria-label="Search notifications"
          value={q}
          placeholder="Search title, message or person…"
          className="min-w-[240px] flex-1"
          onChange={(event) => setQ(event.target.value)}
        />
        <div className="w-48 shrink-0">
          <Select
            aria-label="Filter by type"
            value={type}
            onChange={(event) => setType(event.target.value)}
          >
            <option value="">All types</option>
            {types.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex gap-1">
          {(["all", "unread", "read"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={state === value}
              onClick={() => setState(value)}
              className={cn(
                "rounded-md px-2.5 py-1.5 text-xs font-medium capitalize transition",
                state === value
                  ? "bg-teal/12 text-teal"
                  : "text-slate-muted hover:bg-mist hover:text-ink",
              )}
            >
              {value}
            </button>
          ))}
        </div>
        <Button
          variant="secondary"
          size="sm"
          icon={<RefreshIcon />}
          disabled={loading}
          onClick={() => void load(offset)}
        >
          Refresh
        </Button>
        {error ? <p className="w-full text-sm text-rose">{error}</p> : null}
      </div>

      <div className="hidden items-center gap-3 border-b border-line px-4 py-2.5 md:flex">
        <div className={cn("grid min-w-0 flex-1 gap-3", COLUMNS)}>
          <span className="th-label">Notification</span>
          <span className="th-label">Recipient</span>
          <span className="th-label">Sent</span>
          <span className="th-label">Status</span>
        </div>
        <span className="th-label w-10 shrink-0 text-right" />
      </div>

      {page.items.length === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-slate-muted">
          {loading ? "Loading…" : "No notifications match."}
        </p>
      ) : (
        <ul className={cn(loading && "opacity-60")}>
          {page.items.map((item) => (
            <li
              key={item.id}
              className="flex items-center gap-3 border-b border-line/60 px-4 py-2.5 last:border-0 hover:bg-mist/70"
            >
              <div className={cn("grid min-w-0 flex-1 items-center gap-3", COLUMNS)}>
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <p className="truncate text-sm font-medium">{item.title}</p>
                    <Badge tone={typeTone(item.type)}>{labels[item.type] ?? item.type}</Badge>
                    {item.source === "system" ? <Badge>Atlas</Badge> : null}
                  </div>
                  <p className="truncate text-xs text-slate-muted">
                    {item.body}
                    {item.activity_id ? (
                      <>
                        {" · "}
                        <Link
                          href={`/admin/activities/${item.activity_id}`}
                          className="font-medium text-teal hover:underline"
                        >
                          Activity
                        </Link>
                      </>
                    ) : null}
                  </p>
                </div>
                <p className="truncate text-sm text-ink-soft" title={item.user_id}>
                  {item.user_name ?? item.user_id}
                </p>
                <p className="text-sm text-slate-muted">{formatRelative(item.created_at)}</p>
                <div>
                  <Badge dot tone={item.read_at ? "neutral" : "success"}>
                    {item.read_at ? "Read" : "Unread"}
                  </Badge>
                </div>
              </div>
              <div className="w-10 shrink-0 text-right">
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Delete ${item.title}`}
                  onClick={() => void onDelete(item.id)}
                >
                  <TrashIcon />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {page.total > PAGE_SIZE ? (
        <div className="flex items-center justify-between border-t border-line px-4 py-2.5 text-xs text-slate-muted">
          <span>
            {offset + 1}–{last} of {page.total}
          </span>
          <div className="flex gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={offset === 0 || loading}
              onClick={() => void load(Math.max(0, offset - PAGE_SIZE))}
            >
              Previous
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={last >= page.total || loading}
              onClick={() => void load(offset + PAGE_SIZE)}
            >
              Next
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

// ------------------------------------------------------------------ send

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-teal/12 text-xs font-semibold text-teal">
        {n}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <p className="text-sm font-semibold">{title}</p>
        {children}
      </div>
    </div>
  );
}

function SendForm({
  users,
  types,
  prefillUserId,
  getAccessToken,
  onSent,
}: {
  users: TenantUser[];
  types: NotificationTypeOption[];
  prefillUserId: string | null;
  getAccessToken: () => Promise<string>;
  onSent: () => void;
}) {
  const prefilled = prefillUserId && users.some((u) => u.userId === prefillUserId);
  const [everyone, setEveryone] = useState(!prefilled);
  const [userId, setUserId] = useState(prefilled ? prefillUserId! : "");
  const [activities, setActivities] = useState<ActivitySummary[]>([]);
  const [activityId, setActivityId] = useState("");
  const [type, setType] = useState<NotificationType>("general");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [estimate, setEstimate] = useState<{ recipients: number; devices: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const target = everyone ? null : userId || null;
  const person = users.find((user) => user.userId === userId);

  useEffect(() => {
    setActivityId("");
    setActivities([]);
    if (!target) return;
    let cancelled = false;
    void (async () => {
      try {
        const page = await listActivities(await getAccessToken(), {
          userId: target,
          pageSize: 20,
        });
        if (!cancelled) setActivities(page.items);
      } catch {
        if (!cancelled) setActivities([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getAccessToken, target]);

  useEffect(() => {
    if (!everyone && !userId) {
      setEstimate(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const next = await deliveryEstimate(await getAccessToken(), target);
        if (!cancelled) setEstimate(next);
      } catch {
        if (!cancelled) setEstimate(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [everyone, getAccessToken, target, userId]);

  async function onSend() {
    if (!title.trim() || !body.trim()) {
      setError("Add a title and a message.");
      return;
    }
    if (!everyone && !userId) {
      setError("Pick a person.");
      return;
    }
    setBusy(true);
    setError(null);
    setBanner(null);
    try {
      const result = await sendNotification(await getAccessToken(), {
        title: title.trim(),
        body: body.trim(),
        type,
        userId: target,
        activityId: target && activityId ? activityId : null,
      });
      setTitle("");
      setBody("");
      setActivityId("");
      setBanner(
        `Sent to ${result.recipient_count} ${result.recipient_count === 1 ? "person" : "people"}` +
          (result.devices ? `, pushed to ${result.devices} device${result.devices === 1 ? "" : "s"}` : ""),
      );
      window.setTimeout(onSent, 1200);
    } catch (reason) {
      setError(formatApiError(reason, "Send failed"));
    } finally {
      setBusy(false);
    }
  }

  const chip = (active: boolean) =>
    cn(
      "rounded-md border px-3 py-1.5 text-xs font-medium transition",
      active ? "border-ink bg-ink text-canvas" : "border-line bg-raised text-slate-muted hover:text-ink",
    );

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
      <section className="space-y-5 rounded-xl border border-line bg-raised/40 p-4">
        <Step n={1} title="Who gets it">
          <div className="flex flex-wrap gap-2">
            <button type="button" className={chip(everyone)} onClick={() => setEveryone(true)}>
              Everyone ({users.length})
            </button>
            <button type="button" className={chip(!everyone)} onClick={() => setEveryone(false)}>
              One person
            </button>
          </div>
          {users.length === 0 ? (
            <p className="text-xs text-amber">
              No active members yet.{" "}
              <Link href="/admin/users" className="font-semibold underline">
                Add a user
              </Link>{" "}
              first.
            </p>
          ) : null}
          {!everyone ? (
            <div>
              <Label htmlFor="notify-user">Person</Label>
              <SearchableSelect
                id="notify-user"
                value={userId}
                onChange={setUserId}
                placeholder="Search people…"
                emptyMessage="No matching people"
                options={users.map((user) => ({
                  value: user.userId,
                  label: `${user.displayName}${user.email ? ` · ${user.email}` : ""}`,
                }))}
              />
            </div>
          ) : null}
        </Step>

        <Step n={2} title="About one of their activities (optional)">
          {everyone ? (
            <p className="text-xs text-slate-muted">
              Pick one person to point the notification at one of their activities.
            </p>
          ) : !userId ? (
            <p className="text-xs text-slate-muted">Pick a person first.</p>
          ) : activities.length === 0 ? (
            <p className="text-xs text-slate-muted">{person?.displayName ?? "They"} have no activities yet.</p>
          ) : (
            <div className="max-w-xl">
              <Select
                aria-label="Activity"
                value={activityId}
                onChange={(event) => setActivityId(event.target.value)}
              >
                <option value="">No activity</option>
                {activities.map((activity) => (
                  <option key={activity.id} value={activity.id}>
                    {activity.name.slice(0, 70)}
                    {activity.targetName ? ` · ${activity.targetName}` : ""} ·{" "}
                    {formatRelative(activity.lastActivityAt ?? activity.createdAt)}
                  </option>
                ))}
              </Select>
              <p className="mt-1 text-xs text-slate-muted">
                Opening the notification opens this activity.
              </p>
            </div>
          )}
        </Step>

        <Step n={3} title="Type">
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Type">
            {types.map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={type === option.value}
                className={chip(type === option.value)}
                onClick={() => setType(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </Step>

        <Step n={4} title="Message">
          <div>
            <div className="flex items-baseline justify-between">
              <Label htmlFor="notify-title">Title</Label>
              <span className="text-[11px] tabular-nums text-slate-muted">
                {title.length}/{TITLE_MAX}
              </span>
            </div>
            <Input
              id="notify-title"
              value={title}
              maxLength={TITLE_MAX}
              placeholder="Maintenance window tonight"
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div>
            <div className="flex items-baseline justify-between">
              <Label htmlFor="notify-body">Message</Label>
              <span className="text-[11px] tabular-nums text-slate-muted">
                {body.length}/{BODY_MAX}
              </span>
            </div>
            <Textarea
              id="notify-body"
              value={body}
              maxLength={BODY_MAX}
              rows={3}
              placeholder="Keep it short: it has to fit on a lock screen."
              onChange={(event) => setBody(event.target.value)}
            />
          </div>
          {error ? <p className="text-sm text-rose">{error}</p> : null}
          {banner ? (
            <p className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm">{banner}</p>
          ) : null}
          <Button
            variant="accent"
            size="sm"
            icon={<SendIcon />}
            onClick={() => void onSend()}
            disabled={busy || users.length === 0}
          >
            {busy ? "Sending…" : "Send notification"}
          </Button>
        </Step>
      </section>

      <aside className="space-y-3">
        <div className="rounded-2xl border border-line bg-ink/90 p-4 text-canvas shadow-sm">
          <p className="text-[10px] uppercase tracking-[0.14em] opacity-60">Lock screen preview</p>
          <div className="mt-3 rounded-xl bg-canvas/15 p-3 backdrop-blur">
            <div className="flex items-center justify-between text-[11px] opacity-70">
              <span className="font-semibold">Atlas</span>
              <span>now</span>
            </div>
            <p className="mt-1 text-sm font-semibold">{title.trim() || "Title"}</p>
            <p className="line-clamp-4 text-xs opacity-80">{body.trim() || "Your message"}</p>
          </div>
        </div>
        <div className="rounded-xl border border-line bg-raised/40 p-4 text-sm">
          <p className="th-label">Delivery</p>
          {estimate ? (
            <p className="mt-1">
              Reaches <strong>{estimate.recipients}</strong>{" "}
              {estimate.recipients === 1 ? "person" : "people"} in their bell.{" "}
              <strong>{estimate.devices}</strong> device{estimate.devices === 1 ? "" : "s"} also get a
              push.
            </p>
          ) : (
            <p className="mt-1 text-slate-muted">Pick who gets it to see who it reaches.</p>
          )}
        </div>
      </aside>
    </div>
  );
}

// ------------------------------------------------------------------ devices

function DeviceList({
  getAccessToken,
  onCount,
}: {
  getAccessToken: () => Promise<string>;
  onCount: (count: number) => void;
}) {
  const [devices, setDevices] = useState<PushDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const rows = await listDevices(await getAccessToken());
      setDevices(rows);
      onCount(rows.length);
      setError(null);
    } catch (reason) {
      setError(formatApiError(reason, "Could not load devices"));
    }
  }, [getAccessToken, onCount]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onRemove(device: PushDevice) {
    if (!window.confirm(`Stop pushing to ${device.label || "this device"}?`)) return;
    try {
      await removeDevice(await getAccessToken(), device.id);
      await load();
    } catch (reason) {
      setError(formatApiError(reason, "Remove failed"));
    }
  }

  return (
    <section className="table-shell rounded-xl">
      <div className="border-b border-line px-4 py-3">
        <p className="text-sm text-slate-muted">
          Browsers where people turned on notifications from their bell. Removing one stops pushes
          there; they can turn it back on.
        </p>
        {error ? <p className="mt-1 text-sm text-rose">{error}</p> : null}
      </div>
      {devices === null ? (
        <p className="px-4 py-10 text-center text-sm text-slate-muted">Loading…</p>
      ) : devices.length === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-slate-muted">
          No devices yet. People turn on push from the bell, on each browser they use.
        </p>
      ) : (
        <ul>
          {devices.map((device) => (
            <li
              key={device.id}
              className="flex items-center gap-3 border-b border-line/60 px-4 py-2.5 last:border-0 hover:bg-mist/70"
            >
              <div className="grid min-w-0 flex-1 items-center gap-3 md:grid-cols-[1fr_1fr_1fr_0.6fr]">
                <p className="truncate text-sm font-medium">{device.user_name ?? device.user_id}</p>
                <p className="truncate text-sm text-ink-soft">
                  {device.label || "Browser"} · {device.push_service}
                </p>
                <p className="text-sm text-slate-muted">
                  {device.last_sent_at
                    ? `Last push ${formatRelative(device.last_sent_at)}`
                    : `Added ${formatRelative(device.created_at)}`}
                </p>
                <div>
                  {device.failures > 0 ? (
                    <Badge tone="warning">{device.failures} failed</Badge>
                  ) : (
                    <Badge tone="success">OK</Badge>
                  )}
                </div>
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Remove ${device.label || "device"}`}
                onClick={() => void onRemove(device)}
              >
                <TrashIcon />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
