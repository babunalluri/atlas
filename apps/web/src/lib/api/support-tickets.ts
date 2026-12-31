/** Support Tickets (`/admin/support-tickets`): the L1/L2 support desk. */

import { apiFetch } from "@/lib/agentos/client";
import { mapActivityDetail, type ActivityDetail } from "@/lib/api/activities";

export type TicketStatus = "open" | "in_progress" | "escalated" | "resolved";
export type TicketTab = "all" | "unassigned" | "assigned" | "escalated" | "closed";
export type TicketAction = "start_work" | "escalate" | "resolve";

export const TICKET_TABS: Array<{ value: TicketTab; label: string }> = [
  { value: "all", label: "All tickets" },
  { value: "unassigned", label: "Unassigned" },
  { value: "assigned", label: "Assigned" },
  { value: "escalated", label: "Escalated" },
  { value: "closed", label: "Closed" },
];

export const TICKET_PAGE_SIZE = 25;

export function ticketStatusLabel(status: string, level = 1): string {
  switch (status) {
    case "open":
      return "Unassigned";
    case "in_progress":
      return level === 2 ? "In progress · L2" : "In progress";
    case "escalated":
      return "Escalated to L2";
    case "resolved":
      return "Closed";
    default:
      return status;
  }
}

export function ticketStatusTone(
  status: string,
): "success" | "warning" | "danger" | "info" | "neutral" {
  switch (status) {
    case "open":
      return "warning";
    case "in_progress":
      return "info";
    case "escalated":
      return "danger";
    case "resolved":
      return "success";
    default:
      return "neutral";
  }
}

export function ticketEventLabel(kind: string): string {
  switch (kind) {
    case "created":
      return "Created";
    case "work_started":
      return "Work started";
    case "escalated":
      return "Escalated to L2";
    case "resolved":
      return "Closed";
    default:
      return kind;
  }
}

export function ticketNumber(number: number): string {
  return `#${number}`;
}

export interface TicketActivity {
  id: string;
  name: string;
  channel: string;
  targetType: string;
  targetName: string | null;
}

export interface SupportTicket {
  id: string;
  number: number;
  status: TicketStatus;
  level: 1 | 2;
  message: string | null;
  requesterId: string;
  requesterLabel: string;
  createdByLabel: string;
  assigneeId: string | null;
  assigneeLabel: string | null;
  activity: TicketActivity;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  actions: TicketAction[];
}

export interface TicketEvent {
  id: string;
  kind: string;
  actorLabel: string;
  note: string | null;
  at: string;
}

export interface SupportTicketDetail extends SupportTicket {
  resolution: string | null;
  escalatedByLabel: string | null;
  events: TicketEvent[];
}

export interface TicketCounts {
  total: number;
  unassigned: number;
  assigned: number;
  escalated: number;
  closed: number;
}

export interface TicketPage {
  items: SupportTicket[];
  total: number;
  page: number;
  pageSize: number;
  counts: TicketCounts;
}

/** What the person who raised a ticket sees on their own conversation. */
export interface RequesterTicket {
  id: string;
  number: number;
  status: TicketStatus;
  message: string | null;
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
  history: Array<{ kind: string; at: string }>;
}

type Raw = Record<string, unknown>;
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const strOrNull = (value: unknown): string | null =>
  typeof value === "string" && value ? value : null;
const num = (value: unknown): number => (typeof value === "number" ? value : 0);

export function mapTicket(raw: Raw): SupportTicket {
  const activity = (raw.activity ?? {}) as Raw;
  return {
    id: str(raw.id),
    number: num(raw.number),
    status: str(raw.status) as TicketStatus,
    level: raw.level === 2 ? 2 : 1,
    message: strOrNull(raw.message),
    requesterId: str(raw.requester_id),
    requesterLabel: str(raw.requester_label),
    createdByLabel: str(raw.created_by_label),
    assigneeId: strOrNull(raw.assignee_id),
    assigneeLabel: strOrNull(raw.assignee_label),
    activity: {
      id: str(activity.id),
      name: str(activity.name),
      channel: str(activity.channel),
      targetType: str(activity.target_type),
      targetName: strOrNull(activity.target_name),
    },
    createdAt: str(raw.created_at),
    updatedAt: str(raw.updated_at),
    resolvedAt: strOrNull(raw.resolved_at),
    actions: Array.isArray(raw.actions) ? (raw.actions as TicketAction[]) : [],
  };
}

export function mapTicketDetail(raw: Raw): SupportTicketDetail {
  const events = Array.isArray(raw.events) ? (raw.events as Raw[]) : [];
  return {
    ...mapTicket(raw),
    resolution: strOrNull(raw.resolution),
    escalatedByLabel: strOrNull(raw.escalated_by_label),
    events: events.map((event) => ({
      id: str(event.id),
      kind: str(event.kind),
      actorLabel: str(event.actor_label),
      note: strOrNull(event.note),
      at: str(event.at),
    })),
  };
}

export function mapRequesterTicket(raw: Raw): RequesterTicket {
  const history = Array.isArray(raw.history) ? (raw.history as Raw[]) : [];
  return {
    id: str(raw.id),
    number: num(raw.number),
    status: str(raw.status) as TicketStatus,
    message: strOrNull(raw.message),
    resolution: strOrNull(raw.resolution),
    createdAt: str(raw.created_at),
    resolvedAt: strOrNull(raw.resolved_at),
    history: history.map((item) => ({ kind: str(item.kind), at: str(item.at) })),
  };
}

export interface TicketQuery {
  tab?: TicketTab;
  q?: string;
  activityId?: string;
  page?: number;
  pageSize?: number;
}

export function ticketQueryString(query: TicketQuery): string {
  const params = new URLSearchParams();
  if (query.tab && query.tab !== "all") params.set("tab", query.tab);
  if (query.q?.trim()) params.set("q", query.q.trim());
  if (query.activityId) params.set("activity_id", query.activityId);
  if (query.page && query.page > 1) params.set("page", String(query.page));
  if (query.pageSize) params.set("page_size", String(query.pageSize));
  const text = params.toString();
  return text ? `?${text}` : "";
}

const base = "/admin/support-tickets";
const one = (id: string) => `${base}/${encodeURIComponent(id)}`;

export async function listTickets(accessToken: string, query: TicketQuery = {}): Promise<TicketPage> {
  const raw = await apiFetch<Raw>(`${base}${ticketQueryString(query)}`, { accessToken });
  const counts = (raw.counts ?? {}) as Raw;
  return {
    items: (Array.isArray(raw.items) ? (raw.items as Raw[]) : []).map(mapTicket),
    total: num(raw.total),
    page: num(raw.page) || 1,
    pageSize: num(raw.page_size) || TICKET_PAGE_SIZE,
    counts: {
      total: num(counts.total),
      unassigned: num(counts.unassigned),
      assigned: num(counts.assigned),
      escalated: num(counts.escalated),
      closed: num(counts.closed),
    },
  };
}

export async function getTicket(accessToken: string, id: string): Promise<SupportTicketDetail> {
  return mapTicketDetail(await apiFetch<Raw>(one(id), { accessToken }));
}

export async function getTicketActivity(accessToken: string, id: string): Promise<ActivityDetail> {
  return mapActivityDetail(await apiFetch<Raw>(`${one(id)}/activity`, { accessToken }));
}

export async function createTicket(
  accessToken: string,
  input: { activityId: string; message?: string },
): Promise<SupportTicketDetail> {
  const raw = await apiFetch<Raw>(base, {
    accessToken,
    method: "POST",
    body: { activity_id: input.activityId, message: input.message?.trim() || null },
  });
  return mapTicketDetail(raw);
}

export async function runTicketAction(
  accessToken: string,
  id: string,
  action: TicketAction,
  note?: string,
): Promise<SupportTicketDetail> {
  const path = action === "start_work" ? "work" : action;
  const raw = await apiFetch<Raw>(`${one(id)}/${path}`, {
    accessToken,
    method: "POST",
    body: action === "start_work" ? undefined : { note: note?.trim() || null },
  });
  return mapTicketDetail(raw);
}

export async function listMyTickets(
  accessToken: string,
  sessionId: string,
): Promise<RequesterTicket[]> {
  const raw = await apiFetch<Raw[]>(`/api/sessions/${encodeURIComponent(sessionId)}/tickets`, {
    accessToken,
  });
  return (Array.isArray(raw) ? raw : []).map(mapRequesterTicket);
}

export async function raiseMyTicket(
  accessToken: string,
  sessionId: string,
  message?: string,
): Promise<RequesterTicket> {
  const raw = await apiFetch<Raw>(`/api/sessions/${encodeURIComponent(sessionId)}/tickets`, {
    accessToken,
    method: "POST",
    body: { message: message?.trim() || null },
  });
  return mapRequesterTicket(raw);
}
