/**
 * Notifications: the inbox bell, the admin console, and Web Push devices.
 *
 * Members use `/api/me/notifications` (their own inbox and devices). Admins use
 * `/admin/notifications` (send, browse, delete, devices).
 */

import { apiFetch } from "@/lib/agentos/client";

export type NotificationType =
  | "general"
  | "announcement"
  | "persona_message"
  | "greeting"
  | "reminder"
  | "schedule"
  | "support"
  | "alert"
  | "approval_request"
  | "platform";

export const TITLE_MAX = 80;
export const BODY_MAX = 240;

export interface AppNotification {
  id: string;
  batch_id: string;
  title: string;
  body: string;
  audience: "user" | "all";
  type: NotificationType;
  source: "admin" | "system";
  activity_id: string | null;
  /** An in-app path ("/admin/…") to open. */
  link: string | null;
  created_by: string;
  read_at: string | null;
  created_at: string;
}

export interface AdminNotification extends AppNotification {
  user_id: string;
  user_name: string | null;
}

export interface NotificationPage {
  items: AdminNotification[];
  total: number;
  counts: { total: number; unread: number; devices: number };
}

export interface NotificationTypeOption {
  value: NotificationType;
  label: string;
  can_send: boolean;
}

export interface PushDevice {
  id: string;
  user_id: string;
  user_name: string | null;
  label: string;
  push_service: string;
  last_sent_at: string | null;
  failures: number;
  created_at: string;
}

export interface SendResult {
  batch_id: string;
  audience: "user" | "all";
  recipient_count: number;
  devices: number;
  title: string;
}

/** Badge colour per type. */
export function typeTone(type: NotificationType): "neutral" | "success" | "warning" | "danger" | "info" {
  switch (type) {
    case "alert":
      return "danger";
    case "approval_request":
    case "reminder":
      return "warning";
    case "announcement":
    case "platform":
    case "support":
      return "info";
    case "schedule":
    case "greeting":
    case "persona_message":
      return "success";
    default:
      return "neutral";
  }
}

/** Only a path inside Atlas, as the server's safe_link allows: browsers read "\\" as "/"
 * and drop tabs and newlines, so either would turn "/\\host" into "//host". */
function inAppPath(link: string): boolean {
  // eslint-disable-next-line no-control-regex
  return link.startsWith("/") && !link.startsWith("//") && !/[\\\u0000-\u001f\u007f]/.test(link);
}

/**
 * Where opening a notification goes. Admin pages take the activity in the console;
 * the workspace opens it in the member's own traces.
 */
export function notificationTarget(
  item: Pick<AppNotification, "link" | "activity_id">,
  surface: "admin" | "workspace",
): { kind: "path"; path: string } | { kind: "activity"; id: string } | null {
  if (item.link && inAppPath(item.link)) {
    return { kind: "path", path: item.link };
  }
  if (item.activity_id) {
    return surface === "admin"
      ? { kind: "path", path: `/admin/activities/${item.activity_id}` }
      : { kind: "activity", id: item.activity_id };
  }
  return null;
}

// ------------------------------------------------------------------ member

export function listMyNotifications(
  accessToken: string,
  opts: { unreadOnly?: boolean; limit?: number } = {},
): Promise<AppNotification[]> {
  const params = new URLSearchParams();
  if (opts.unreadOnly) params.set("unread_only", "true");
  if (opts.limit != null) params.set("limit", String(opts.limit));
  const qs = params.toString();
  return apiFetch(`/api/me/notifications${qs ? `?${qs}` : ""}`, { accessToken });
}

export async function getMyUnreadCount(accessToken: string): Promise<number> {
  const row = await apiFetch<{ count: number }>("/api/me/notifications/unread-count", {
    accessToken,
  });
  return row.count;
}

export function markRead(accessToken: string, id: string): Promise<AppNotification> {
  return apiFetch(`/api/me/notifications/${encodeURIComponent(id)}/read`, {
    accessToken,
    method: "POST",
  });
}

export async function markAllRead(accessToken: string): Promise<number> {
  const row = await apiFetch<{ updated: number }>("/api/me/notifications/read-all", {
    accessToken,
    method: "POST",
  });
  return row.updated;
}

export function deleteMyNotification(accessToken: string, id: string): Promise<void> {
  return apiFetch(`/api/me/notifications/${encodeURIComponent(id)}`, {
    accessToken,
    method: "DELETE",
  });
}

export function getPushConfig(
  accessToken: string,
): Promise<{ enabled: boolean; public_key: string | null }> {
  return apiFetch("/api/me/notifications/push", { accessToken });
}

export function savePushSubscription(
  accessToken: string,
  subscription: { endpoint: string; keys: { p256dh: string; auth: string }; label: string },
): Promise<PushDevice> {
  return apiFetch("/api/me/notifications/push/subscription", {
    accessToken,
    method: "POST",
    body: subscription,
  });
}

export function removePushSubscription(accessToken: string, endpoint: string): Promise<void> {
  return apiFetch("/api/me/notifications/push/unsubscribe", {
    accessToken,
    method: "POST",
    body: { endpoint },
  });
}

// ------------------------------------------------------------------ admin

export function listNotifications(
  accessToken: string,
  filters: {
    state?: "all" | "unread" | "read";
    type?: string;
    q?: string;
    userId?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<NotificationPage> {
  const params = new URLSearchParams();
  if (filters.state && filters.state !== "all") params.set("state", filters.state);
  if (filters.type) params.set("type", filters.type);
  if (filters.q?.trim()) params.set("q", filters.q.trim());
  if (filters.userId) params.set("user_id", filters.userId);
  params.set("limit", String(filters.limit ?? 25));
  if (filters.offset) params.set("offset", String(filters.offset));
  return apiFetch(`/admin/notifications?${params}`, { accessToken });
}

export function listNotificationTypes(accessToken: string): Promise<NotificationTypeOption[]> {
  return apiFetch("/admin/notifications/types", { accessToken });
}

export function sendNotification(
  accessToken: string,
  input: {
    title: string;
    body: string;
    type: NotificationType;
    userId: string | null;
    activityId: string | null;
  },
): Promise<SendResult> {
  return apiFetch("/admin/notifications", {
    accessToken,
    method: "POST",
    body: {
      title: input.title,
      body: input.body,
      type: input.type,
      user_id: input.userId,
      activity_id: input.activityId,
    },
  });
}

export function deliveryEstimate(
  accessToken: string,
  userId: string | null,
): Promise<{ recipients: number; devices: number }> {
  const qs = userId ? `?user_id=${encodeURIComponent(userId)}` : "";
  return apiFetch(`/admin/notifications/estimate${qs}`, { accessToken });
}

export function deleteNotification(accessToken: string, id: string): Promise<void> {
  return apiFetch(`/admin/notifications/${encodeURIComponent(id)}`, {
    accessToken,
    method: "DELETE",
  });
}

export function listDevices(accessToken: string): Promise<PushDevice[]> {
  return apiFetch("/admin/notifications/devices", { accessToken });
}

export function removeDevice(accessToken: string, id: string): Promise<void> {
  return apiFetch(`/admin/notifications/devices/${encodeURIComponent(id)}`, {
    accessToken,
    method: "DELETE",
  });
}
