import { useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyIcon, PlusIcon, TrashIcon } from "@/components/ui/icons";
import { Input, Label, Select } from "@/components/ui/Field";
import { SearchableSelect } from "@/components/ui/SearchableSelect";
import {
  createChannelBinding,
  deleteChannelBinding,
  type ChannelBinding,
  type ChannelProvider,
  type CredentialSummary,
} from "@/lib/api/admin";
import {
  CHANNEL_SETUP,
  connectTelegramWebhook,
  listChannelPeople,
  peopleMode,
  personStatusLabel,
  personStatusTone,
  SLACK_PEOPLE_MODES,
  updateChannelBindingConfig,
  withPeopleMode,
  type ChannelPerson,
  type SlackPeopleMode,
} from "@/lib/api/channel-people";
import { useAgentOsToken } from "@/lib/auth/token";

type TargetOption = { id: string; name: string; slug: string };

export function ChannelBindingsPanel({
  initialBindings,
  credentials,
  teams,
  workflows,
}: {
  initialBindings: ChannelBinding[];
  credentials: CredentialSummary[];
  teams: TargetOption[];
  workflows: TargetOption[];
}) {
  const { getAccessToken } = useAgentOsToken();
  const [items, setItems] = useState(initialBindings);
  const [provider, setProvider] = useState<ChannelProvider>("slack");
  const [credentialId, setCredentialId] = useState("");
  const [targetType, setTargetType] = useState<"team" | "workflow">("team");
  const [targetConfigId, setTargetConfigId] = useState("");
  const [externalJson, setExternalJson] = useState("{}");
  const [people, setPeople] = useState<SlackPeopleMode>("guests");
  // Slack people per binding, loaded when an admin opens them.
  const [shown, setShown] = useState<
    Record<string, ChannelPerson[] | "loading">
  >({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const targets = targetType === "team" ? teams : workflows;
  // What happened on each binding's last Telegram connect or copy.
  const [notes, setNotes] = useState<Record<string, string>>({});

  async function onCreate() {
    setBusy(true);
    setError(null);
    try {
      let externalConfig: Record<string, unknown> = {};
      try {
        externalConfig = JSON.parse(externalJson || "{}") as Record<
          string,
          unknown
        >;
      } catch {
        throw new Error("external_config must be valid JSON");
      }
      if (provider === "slack") {
        externalConfig = withPeopleMode(externalConfig, people);
      }
      if (!credentialId || !targetConfigId) {
        throw new Error("Credential and target are required");
      }
      const created = await createChannelBinding(await getAccessToken(), {
        provider,
        credentialId,
        targetType,
        targetConfigId,
        externalConfig,
      });
      setItems((current) => [created, ...current]);
      setExternalJson("{}");
      setPeople("guests");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Create failed");
    } finally {
      setBusy(false);
    }
  }

  async function onPeopleMode(item: ChannelBinding, mode: SlackPeopleMode) {
    setError(null);
    try {
      const updated = await updateChannelBindingConfig(
        await getAccessToken(),
        item.id,
        withPeopleMode(item.externalConfig, mode),
      );
      setItems((current) =>
        current.map((row) => (row.id === item.id ? updated : row)),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Update failed");
    }
  }

  async function togglePeople(id: string) {
    if (shown[id]) {
      setShown(({ [id]: _closed, ...rest }) => rest);
      return;
    }
    setError(null);
    setShown((current) => ({ ...current, [id]: "loading" }));
    try {
      const rows = await listChannelPeople(await getAccessToken(), id);
      setShown((current) => ({ ...current, [id]: rows }));
    } catch (reason) {
      setShown(({ [id]: _failed, ...rest }) => rest);
      setError(
        reason instanceof Error ? reason.message : "Could not load people",
      );
    }
  }

  async function onConnectTelegram(id: string) {
    setError(null);
    try {
      await connectTelegramWebhook(await getAccessToken(), id);
      setNotes((current) => ({
        ...current,
        [id]: "Telegram now sends this bot's messages here, with Atlas's secret.",
      }));
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Could not connect Telegram",
      );
    }
  }

  async function copyWebhook(item: ChannelBinding) {
    try {
      await navigator.clipboard.writeText(item.webhookUrl);
      setNotes((current) => ({
        ...current,
        [item.id]: "Webhook address copied.",
      }));
    } catch {
      setError("Copy failed: select the address and copy it by hand");
    }
  }

  async function onDelete(id: string) {
    setError(null);
    try {
      await deleteChannelBinding(await getAccessToken(), id);
      setItems((current) => current.filter((item) => item.id !== id));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Delete failed");
    }
  }

  return (
    <section className="rounded-xl border border-line bg-raised/40 p-4">
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">Messaging channels</h2>
          <p className="mt-1 text-xs text-slate-muted">
            Bind Slack / Telegram / WhatsApp credentials to a published team or
            flow. Each binding shows the webhook address to give the provider;
            calls that can&apos;t prove they came from it are refused.
          </p>
        </div>
        <Badge tone="info">{items.length}</Badge>
      </div>

      {error ? (
        <p className="mb-3 rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose">
          {error}
        </p>
      ) : null}

      <div className="grid gap-2 md:grid-cols-2 lg:grid-cols-3">
        <div>
          <Label htmlFor="channel-provider">Provider</Label>
          <Select
            id="channel-provider"
            value={provider}
            onChange={(e) => setProvider(e.target.value as ChannelProvider)}
          >
            <option value="slack">Slack</option>
            <option value="telegram">Telegram</option>
            <option value="whatsapp">WhatsApp</option>
          </Select>
        </div>
        <div>
          <Label htmlFor="channel-credential">Credential</Label>
          <SearchableSelect
            id="channel-credential"
            value={credentialId}
            onChange={setCredentialId}
            placeholder="Select credential"
            emptyMessage="No matching credentials"
            options={credentials.map((credential) => ({
              value: credential.id,
              label: `${credential.name} (${credential.provider})`,
            }))}
          />
        </div>
        <div>
          <Label htmlFor="channel-target-type">Target type</Label>
          <Select
            id="channel-target-type"
            value={targetType}
            onChange={(e) => {
              setTargetType(e.target.value as "team" | "workflow");
              setTargetConfigId("");
            }}
          >
            <option value="team">Team</option>
            <option value="workflow">Flow</option>
          </Select>
        </div>
        <div className="md:col-span-2">
          <Label htmlFor="channel-target">Published target</Label>
          <SearchableSelect
            id="channel-target"
            value={targetConfigId}
            onChange={setTargetConfigId}
            placeholder={`Select ${targetType}`}
            emptyMessage={`No matching ${targetType}s`}
            options={targets.map((target) => ({
              value: target.id,
              label: `${target.name} (/${target.slug})`,
            }))}
          />
        </div>
        {provider === "slack" ? (
          <div className="md:col-span-2 lg:col-span-3">
            <Label htmlFor="channel-people">Slack people</Label>
            <Select
              id="channel-people"
              value={people}
              onChange={(e) => setPeople(e.target.value as SlackPeopleMode)}
            >
              {SLACK_PEOPLE_MODES.map((mode) => (
                <option key={mode.value} value={mode.value}>
                  {mode.label}
                </option>
              ))}
            </Select>
            <p className="mt-1 text-xs text-slate-muted">
              {SLACK_PEOPLE_MODES.find((mode) => mode.value === people)?.hint}
              {people !== "guests"
                ? " The bot token needs the users:read and users:read.email scopes; set team_id below to your workspace (T…)."
                : null}
            </p>
          </div>
        ) : null}
        <div className="md:col-span-2 lg:col-span-3">
          <Label htmlFor="channel-external">external_config JSON</Label>
          <Input
            id="channel-external"
            value={externalJson}
            onChange={(e) => setExternalJson(e.target.value)}
            placeholder='{"channel_id":"C…"} or {"phone_number_id":"…","verify_token":"…"}'
          />
          <p
            className="mt-1 text-xs text-slate-muted"
            data-testid="channel-setup"
          >
            {CHANNEL_SETUP[provider]}
          </p>
        </div>
      </div>
      <div className="mt-3">
        <Button
          variant="accent"
          icon={<PlusIcon />}
          disabled={busy}
          onClick={() => void onCreate()}
        >
          {busy ? "Saving…" : "Add binding"}
        </Button>
      </div>

      <ul className="mt-4 space-y-2">
        {items.map((item) => {
          const open = shown[item.id];
          return (
            <li
              key={item.id}
              className="rounded-md border border-line px-3 py-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {item.provider} → {item.targetType}{" "}
                    <span className="mono-cell text-slate-muted">
                      {item.targetConfigId}
                    </span>
                  </p>
                  <p className="mono-cell truncate text-xs text-slate-muted">
                    {JSON.stringify(item.externalConfig)}
                  </p>
                  <p className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-slate-muted">
                    <span className="shrink-0">Webhook:</span>
                    <span
                      className="mono-cell truncate"
                      data-testid="webhook-url"
                    >
                      {item.webhookUrl}
                    </span>
                    <button
                      type="button"
                      className="shrink-0 rounded p-0.5 hover:text-ink"
                      aria-label="Copy webhook address"
                      onClick={() => void copyWebhook(item)}
                    >
                      <CopyIcon className="h-3.5 w-3.5" />
                    </button>
                  </p>
                  {notes[item.id] ? (
                    <p className="mt-0.5 text-xs text-teal" role="status">
                      {notes[item.id]}
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {item.provider === "telegram" ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void onConnectTelegram(item.id)}
                    >
                      Connect webhook
                    </Button>
                  ) : null}
                  {item.provider === "slack" ? (
                    <>
                      <Select
                        aria-label="Slack people"
                        className="!w-auto py-1.5"
                        value={peopleMode(item.externalConfig)}
                        onChange={(e) =>
                          void onPeopleMode(
                            item,
                            e.target.value as SlackPeopleMode,
                          )
                        }
                      >
                        {SLACK_PEOPLE_MODES.map((mode) => (
                          <option key={mode.value} value={mode.value}>
                            {mode.label}
                          </option>
                        ))}
                      </Select>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void togglePeople(item.id)}
                      >
                        {open ? "Hide people" : "People"}
                      </Button>
                    </>
                  ) : null}
                  <Badge tone={item.active ? "success" : "neutral"}>
                    {item.active ? "active" : "inactive"}
                  </Badge>
                  <Button
                    size="sm"
                    variant="danger"
                    icon={<TrashIcon />}
                    onClick={() => void onDelete(item.id)}
                  >
                    Delete
                  </Button>
                </div>
              </div>
              {open === "loading" ? (
                <p className="mt-2 text-xs text-slate-muted">Loading people…</p>
              ) : open ? (
                <ChannelPeopleList people={open} />
              ) : null}
            </li>
          );
        })}
        {items.length === 0 ? (
          <li className="py-6 text-center text-sm text-slate-muted">
            No channel bindings yet.
          </li>
        ) : null}
      </ul>
    </section>
  );
}

function ChannelPeopleList({ people }: { people: ChannelPerson[] }) {
  if (people.length === 0) {
    return (
      <p className="mt-2 text-xs text-slate-muted">
        Nobody has been matched yet. People appear here after they message the
        bot (in &ldquo;match&rdquo; mode, in a direct message).
      </p>
    );
  }
  return (
    <ul
      className="mt-2 divide-y divide-line border-t border-line"
      aria-label="Slack people"
    >
      {people.map((person) => (
        <li
          key={person.slackUser}
          className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-xs"
        >
          <span className="min-w-0">
            <span className="font-medium">
              {person.name || person.slackUser}
            </span>{" "}
            <span className="mono-cell text-slate-muted">
              {person.slackUser}
            </span>
            {person.email ? (
              <span className="text-slate-muted"> · {person.email}</span>
            ) : null}
            {person.memberName ? (
              <span className="text-slate-muted"> → {person.memberName}</span>
            ) : null}
          </span>
          <Badge tone={personStatusTone(person.status)}>
            {personStatusLabel(person.status)}
          </Badge>
        </li>
      ))}
    </ul>
  );
}
