import { apiFetch } from "@/lib/agentos/client";
import type { ChannelBinding, ChannelProvider } from "@/lib/api/admin";

/** Who a Slack binding's people are (external_config.people). */
export type SlackPeopleMode = "guests" | "match" | "members";

export const SLACK_PEOPLE_MODES: Array<{
  value: SlackPeopleMode;
  label: string;
  hint: string;
}> = [
  {
    value: "guests",
    label: "Everyone is a guest",
    hint: "Nobody is matched: every Slack user is an anonymous guest.",
  },
  {
    value: "match",
    label: "Match members in direct messages",
    hint: "A Slack user whose confirmed email is an active member's, and who may run this team or flow, runs as that member in a direct message. Everyone else, and every shared channel, stays a guest.",
  },
  {
    value: "members",
    label: "Members only",
    hint: "Like matching, but anyone who isn't a member with access is told the assistant is for members. In shared channels members are answered as guests.",
  },
];

/** The binding's people mode; anything unknown is "guests", as on the server. */
export function peopleMode(
  config: Record<string, unknown> | undefined,
): SlackPeopleMode {
  const value = config?.people;
  return value === "match" || value === "members" ? value : "guests";
}

/** external_config with the people mode set ("guests" is left out: it is the default). */
export function withPeopleMode(
  config: Record<string, unknown>,
  mode: SlackPeopleMode,
): Record<string, unknown> {
  const next = { ...config };
  delete next.people;
  return mode === "guests" ? next : { ...next, people: mode };
}

export interface ChannelPerson {
  slackUser: string;
  name: string;
  email: string | null;
  status: string;
  memberName: string | null;
  checkedAt: string;
  lastSeenAt: string;
}

const STATUS_LABELS: Record<string, string> = {
  member: "Runs as member",
  no_access: "Member without access",
  not_a_member: "Not a member",
  missing_scope: "Bot lacks users:read.email",
  no_bot_token: "No bot token",
  other_workspace: "Other workspace",
  unconfirmed_email: "Email not confirmed",
  no_email: "No email",
  bot: "Bot",
  deactivated: "Deactivated in Slack",
  slack_unreachable: "Slack unreachable",
};

export function personStatusLabel(status: string): string {
  return STATUS_LABELS[status] ?? `Slack: ${status}`;
}

export function personStatusTone(
  status: string,
): "success" | "warning" | "neutral" {
  if (status === "member") return "success";
  if (status === "no_access" || status === "not_a_member") return "neutral";
  return "warning";
}

type BindingRow = {
  id: string;
  provider: ChannelProvider;
  webhook_url: string;
  credential_id: string;
  target_type: "team" | "workflow";
  target_config_id: string;
  external_config: Record<string, unknown>;
  active: boolean;
  created_at: string;
  updated_at: string;
};

export async function updateChannelBindingConfig(
  accessToken: string,
  bindingId: string,
  externalConfig: Record<string, unknown>,
): Promise<ChannelBinding> {
  const row = await apiFetch<BindingRow>(`/admin/channels/${bindingId}`, {
    accessToken,
    method: "PATCH",
    body: { external_config: externalConfig },
  });
  return {
    id: row.id,
    provider: row.provider,
    webhookUrl: row.webhook_url,
    credentialId: row.credential_id,
    targetType: row.target_type,
    targetConfigId: row.target_config_id,
    externalConfig: row.external_config ?? {},
    active: row.active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listChannelPeople(
  accessToken: string,
  bindingId: string,
): Promise<ChannelPerson[]> {
  const rows = await apiFetch<
    Array<{
      slack_user: string;
      name: string;
      email: string | null;
      status: string;
      member_name: string | null;
      checked_at: string;
      last_seen_at: string;
    }>
  >(`/admin/channels/${bindingId}/people`, { accessToken });
  return rows.map((row) => ({
    slackUser: row.slack_user,
    name: row.name,
    email: row.email,
    status: row.status,
    memberName: row.member_name,
    checkedAt: row.checked_at,
    lastSeenAt: row.last_seen_at,
  }));
}

/** Points the Telegram bot at the binding; Atlas sets the secret Telegram sends back. */
export async function connectTelegramWebhook(
  accessToken: string,
  bindingId: string,
): Promise<{ webhookUrl: string }> {
  const row = await apiFetch<{ ok: boolean; webhook_url: string }>(
    `/admin/channels/${bindingId}/telegram-webhook`,
    { accessToken, method: "POST" },
  );
  return { webhookUrl: row.webhook_url };
}

/** What each provider's credential must hold, and what else the binding needs. */
export const CHANNEL_SETUP: Record<ChannelProvider, string> = {
  slack:
    "Credential: signing_secret|xoxb-bot-token. Slack signs every event; unsigned ones are refused.",
  telegram:
    "Credential: the bot token. After adding the binding, press Connect webhook: Atlas registers the webhook with a secret only Atlas and Telegram know, and refuses calls without it.",
  whatsapp:
    'Credential: access_token|app_secret (Meta app secret). Calls not signed with the app secret are refused. Set {"phone_number_id":"…","verify_token":"16+ characters"} below and use the same verify token in Meta.',
};
