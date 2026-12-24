/**
 * AgentMail (platform admins only): email inboxes each organization's agents use.
 *
 * Each inbox belongs to one organization. Its agents read and send mail through a
 * managed tool; sending and replying always wait for approval. When a webhook secret is
 * set, mail arriving in the inbox is answered by the team or flow picked here.
 * The API key and webhook secret are write-only: the API never sends them back.
 */
import { apiFetch } from "@/lib/agentos/client";

const BASE = "/admin/platform/agent-mail";
const seg = encodeURIComponent;

export type TargetKind = "team" | "workflow";

export interface MailTarget {
  kind: TargetKind;
  id: string;
  name: string;
  /** Only a published team or flow can answer mail. */
  published: boolean;
}

export interface MailInbox {
  id: string;
  orgId: string;
  orgName: string;
  orgSlug: string;
  inboxId: string;
  hasWebhookSecret: boolean;
  enabled: boolean;
  target: MailTarget | null;
  /** Paste into AgentMail as the webhook for `message.received`. */
  webhookUrl: string;
  toolSlug: string;
  lastEventAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface MailInboxInput {
  /** Create only; an inbox can't move to another organization. */
  orgId?: string;
  /** Create only. */
  inboxId?: string;
  /** Empty when editing keeps the current key. */
  apiKey: string;
  /** Empty when editing keeps the current secret. */
  webhookSecret: string;
  clearWebhookSecret?: boolean;
  /** "kind:id", or "" for none. */
  target: string;
  enabled: boolean;
}

type RawTarget = { kind: TargetKind; id: string; name: string; published: boolean };

type Raw = {
  id: string;
  org_id: string;
  org_name: string;
  org_slug: string;
  inbox_id: string;
  has_webhook_secret: boolean;
  enabled: boolean;
  target: RawTarget | null;
  webhook_url: string;
  tool_slug: string;
  last_event_at: string | null;
  last_error: string | null;
  updated_at: string;
};

function mapRow(row: Raw): MailInbox {
  return {
    id: row.id,
    orgId: row.org_id,
    orgName: row.org_name,
    orgSlug: row.org_slug,
    inboxId: row.inbox_id,
    hasWebhookSecret: row.has_webhook_secret,
    enabled: row.enabled,
    target: row.target,
    webhookUrl: row.webhook_url,
    toolSlug: row.tool_slug,
    lastEventAt: row.last_event_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

export function targetKey(target: Pick<MailTarget, "kind" | "id"> | null): string {
  return target ? `${target.kind}:${target.id}` : "";
}

/** The request body; an edit leaves out a key or secret that wasn't typed, keeping it. */
export function inboxBody(input: MailInboxInput, editing: boolean) {
  const [kind, id] = input.target ? input.target.split(":") : [null, null];
  const shared: Record<string, unknown> = {
    target_kind: kind || null,
    target_id: id || null,
    enabled: input.enabled,
  };
  const key = input.apiKey.trim();
  const secret = input.webhookSecret.trim();
  if (!editing) {
    return {
      ...shared,
      org_id: input.orgId,
      inbox_id: (input.inboxId ?? "").trim(),
      api_key: key,
      webhook_secret: secret || null,
    };
  }
  if (key) shared.api_key = key;
  if (input.clearWebhookSecret) shared.clear_webhook_secret = true;
  else if (secret) shared.webhook_secret = secret;
  return shared;
}

export async function listInboxes(token: string): Promise<MailInbox[]> {
  return (await apiFetch<Raw[]>(BASE, { accessToken: token })).map(mapRow);
}

export async function listTargets(token: string, orgId: string): Promise<MailTarget[]> {
  return apiFetch<RawTarget[]>(`${BASE}/targets/${seg(orgId)}`, { accessToken: token });
}

export async function createInbox(token: string, input: MailInboxInput): Promise<MailInbox> {
  return mapRow(
    await apiFetch<Raw>(BASE, { accessToken: token, method: "POST", body: inboxBody(input, false) }),
  );
}

export async function updateInbox(
  token: string,
  row: Pick<MailInbox, "orgId" | "id">,
  input: MailInboxInput,
): Promise<MailInbox> {
  return mapRow(
    await apiFetch<Raw>(`${BASE}/${seg(row.orgId)}/${seg(row.id)}`, {
      accessToken: token,
      method: "PUT",
      body: inboxBody(input, true),
    }),
  );
}

export async function deleteInbox(token: string, row: Pick<MailInbox, "orgId" | "id">): Promise<void> {
  await apiFetch<void>(`${BASE}/${seg(row.orgId)}/${seg(row.id)}`, {
    accessToken: token,
    method: "DELETE",
  });
}

export async function checkInbox(
  token: string,
  row: Pick<MailInbox, "orgId" | "id">,
): Promise<{ ok: boolean; message: string }> {
  return apiFetch(`${BASE}/${seg(row.orgId)}/${seg(row.id)}/check`, {
    accessToken: token,
    method: "POST",
  });
}
