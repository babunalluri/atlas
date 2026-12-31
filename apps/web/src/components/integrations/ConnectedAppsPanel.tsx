import { useCallback, useEffect, useMemo, useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import {
  CheckIcon,
  CopyIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  SettingsGearIcon,
  TrashIcon,
} from "@/components/ui/icons";
import { Modal } from "@/components/ui/Modal";
import { Switch } from "@/components/ui/Switch";
import { formatApiError } from "@/lib/agentos/client";
import {
  CATEGORY_LABEL,
  PROVIDER_LABEL,
  createInstance,
  deleteInstance,
  filterIntegrations,
  getIntegrationsAdmin,
  listIntegrationConnections,
  parseOrigins,
  revokeIntegrationConnection,
  saveRedirectOrigins,
  scopeLabel,
  setIntegrationEnabled,
  updateInstance,
  type AdminIntegration,
  type AdminIntegrationsState,
  type Category,
  type IntegrationConnection,
  type IntegrationInstance,
} from "@/lib/api/integrations";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

type Dialog =
  | { kind: "settings" }
  | { kind: "instances"; key: string }
  | { kind: "people"; key: string };

export function ConnectedAppsPanel({ initial }: { initial: AdminIntegrationsState }) {
  const { getAccessToken } = useAgentOsToken();
  const [state, setState] = useState(initial);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<Category | "">("");
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const shown = useMemo(
    () => filterIntegrations(state.items, query, category),
    [state.items, query, category],
  );
  const open = dialog && dialog.kind !== "settings"
    ? state.items.find((item) => item.key === dialog.key) ?? null
    : null;

  async function refresh() {
    setBusy("refresh");
    try {
      setState(await getIntegrationsAdmin(await getAccessToken()));
      setError(null);
    } catch (reason) {
      setError(formatApiError(reason, "Could not load integrations"));
    } finally {
      setBusy(null);
    }
  }

  async function toggle(item: AdminIntegration, enabled: boolean) {
    setBusy(item.key);
    setError(null);
    try {
      setState(await setIntegrationEnabled(await getAccessToken(), item.key, enabled));
      setNotice(
        enabled
          ? `${item.name} is on. People can connect it in Settings → Integrations, and its tools can be added to agents.`
          : `${item.name} is off. Its tools are taken away from agents; existing connections are kept.`,
      );
    } catch (reason) {
      setError(formatApiError(reason, `Could not turn ${item.name} ${enabled ? "on" : "off"}`));
    } finally {
      setBusy(null);
    }
  }

  const enabledCount = state.items.filter((item) => item.enabled).length;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-[220px] flex-1">
          <Input
            aria-label="Search integrations"
            placeholder="Search integrations…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="w-44">
          <Select
            aria-label="Category"
            value={category}
            onChange={(event) => setCategory(event.target.value as Category | "")}
          >
            <option value="">All categories</option>
            {state.categories.map((value) => (
              <option key={value} value={value}>
                {CATEGORY_LABEL[value]}
              </option>
            ))}
          </Select>
        </div>
        <Button
          variant="secondary"
          icon={<RefreshIcon />}
          disabled={busy !== null}
          onClick={() => void refresh()}
        >
          Refresh
        </Button>
        <Button
          variant="secondary"
          icon={<SettingsGearIcon />}
          onClick={() => setDialog({ kind: "settings" })}
        >
          Connect settings
        </Button>
      </div>
      <p className="text-xs text-slate-muted">
        {enabledCount} of {state.items.length} apps on. People connect their own account; agents
        act with the connection of whoever runs them. Sending and posting always ask for approval.
      </p>

      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {notice ? (
        <p role="status" className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm">
          {notice}
        </p>
      ) : null}

      {shown.length === 0 ? (
        <p className="rounded-xl border border-line bg-raised/40 px-4 py-8 text-center text-sm text-slate-muted">
          No integrations match.
        </p>
      ) : (
        <ul className="grid gap-3 lg:grid-cols-2 xl:grid-cols-3">
          {shown.map((item) => {
            const ownApp = item.instances.some((instance) => instance.client_id);
            return (
              <li
                key={item.key}
                className={cn(
                  "flex flex-col rounded-xl border bg-raised/40 p-4",
                  item.enabled ? "border-teal/40" : "border-line",
                )}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-display text-base font-semibold">{item.name}</h3>
                      <Badge uppercase={false}>{PROVIDER_LABEL[item.provider]}</Badge>
                      <Badge tone="info" uppercase={false}>
                        {CATEGORY_LABEL[item.category]}
                      </Badge>
                    </div>
                    <p className="mt-1 text-sm text-slate-muted">{item.description}</p>
                  </div>
                  <Switch
                    checked={item.enabled}
                    label={`${item.name} on`}
                    disabled={busy !== null}
                    onChange={(value) => void toggle(item, value)}
                  />
                </div>
                <ul className="mt-3 flex flex-wrap gap-1.5">
                  {item.tools.map((tool) => (
                    <li
                      key={tool.name}
                      title={tool.description}
                      className="rounded-md border border-line bg-canvas px-2 py-0.5 font-mono text-[11px]"
                    >
                      {tool.name}
                      {tool.approval ? <span className="ml-1 text-amber">· approval</span> : null}
                    </li>
                  ))}
                </ul>
                {!item.shared_app && !ownApp ? (
                  <p className="mt-3 rounded-md border border-amber/30 bg-amber/10 px-3 py-1.5 text-xs">
                    No shared {PROVIDER_LABEL[item.provider]} app on this Atlas. Add a scoped
                    connection with your own client id and secret before people connect.
                  </p>
                ) : null}
                <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-3">
                  <span className="text-xs text-slate-muted">
                    {item.connections} connected · {item.instances.length} scoped
                  </span>
                  <div className="flex gap-1.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setDialog({ kind: "instances", key: item.key })}
                    >
                      Scoped connections
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setDialog({ kind: "people", key: item.key })}
                    >
                      People
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {dialog?.kind === "settings" ? (
        <ConnectSettingsDialog
          state={state}
          onClose={() => setDialog(null)}
          onSaved={(next) => {
            setState(next);
            setDialog(null);
            setNotice("Connect settings saved.");
          }}
        />
      ) : null}
      {dialog?.kind === "instances" && open ? (
        <InstancesDialog
          item={open}
          onClose={() => setDialog(null)}
          onChanged={(next, message) => {
            setState(next);
            setNotice(message);
          }}
        />
      ) : null}
      {dialog?.kind === "people" && open ? (
        <PeopleDialog
          item={open}
          onClose={() => {
            setDialog(null);
            void refresh();
          }}
        />
      ) : null}
    </div>
  );
}

function ConnectSettingsDialog({
  state,
  onClose,
  onSaved,
}: {
  state: AdminIntegrationsState;
  onClose: () => void;
  onSaved: (next: AdminIntegrationsState) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [text, setText] = useState(state.redirect_origins.join("\n"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const parsed = parseOrigins(text);

  async function save() {
    if (parsed.problem) {
      setError(parsed.problem);
      return;
    }
    setBusy(true);
    try {
      onSaved(await saveRedirectOrigins(await getAccessToken(), parsed.origins));
    } catch (reason) {
      setError(formatApiError(reason, "Save failed"));
      setBusy(false);
    }
  }

  return (
    <Modal title="Connect settings" onClose={onClose} className="h-auto max-w-xl">
      <div className="space-y-4 p-4 text-sm">
        <div>
          <Label>Redirect URI</Label>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md border border-line bg-canvas px-2 py-1.5 text-xs">
              {state.callback_url}
            </code>
            <Button
              size="sm"
              variant="secondary"
              icon={copied ? <CheckIcon /> : <CopyIcon />}
              onClick={() => {
                void navigator.clipboard?.writeText(state.callback_url);
                setCopied(true);
              }}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <FieldHint>
            Register this in each Google, Microsoft or LinkedIn app people connect through.
          </FieldHint>
        </div>
        <div>
          <Label htmlFor="redirect-origins" hint={`${parsed.origins.length}/20`}>
            Allowed redirect origins
          </Label>
          <Textarea
            id="redirect-origins"
            rows={4}
            value={text}
            placeholder="https://portal.example.com"
            onChange={(event) => {
              setText(event.target.value);
              setError(null);
            }}
          />
          <FieldHint>
            Besides Atlas itself ({state.app_origin}), where a connect flow may send people back
            to, e.g. a Wing&apos;s own site. One origin per line: scheme and host only, https
            except localhost. Any other return address is ignored.
          </FieldHint>
        </div>
        {error || parsed.problem ? (
          <p className="text-rose">{error ?? parsed.problem}</p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy || Boolean(parsed.problem)} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

type Draft = {
  id: string | null;
  name: string;
  scopes: string[];
  client_id: string;
  client_secret: string;
  has_secret: boolean;
};

function draftFrom(item: AdminIntegration, instance?: IntegrationInstance): Draft {
  if (!instance) {
    return {
      id: null,
      name: "",
      scopes: [...item.default_scopes],
      client_id: "",
      client_secret: "",
      has_secret: false,
    };
  }
  return {
    id: instance.id,
    name: instance.name,
    scopes: instance.scopes.filter((scope) => !item.required_scopes.includes(scope)),
    client_id: instance.client_id,
    client_secret: "",
    has_secret: instance.has_secret,
  };
}

function InstancesDialog({
  item,
  onClose,
  onChanged,
}: {
  item: AdminIntegration;
  onClose: () => void;
  onChanged: (next: AdminIntegrationsState, message: string) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const token = await getAccessToken();
      const body = {
        name: draft.name.trim(),
        scopes: draft.scopes,
        client_id: draft.client_id.trim(),
        client_secret: draft.client_secret.trim() || undefined,
      };
      const next = draft.id
        ? await updateInstance(token, draft.id, body)
        : await createInstance(token, item.key, body);
      onChanged(next, `Saved ${body.name}.`);
      setDraft(null);
    } catch (reason) {
      setError(formatApiError(reason, "Save failed"));
    } finally {
      setBusy(false);
    }
  }

  async function remove(instance: IntegrationInstance) {
    const warning =
      instance.connections > 0
        ? ` ${instance.connections} ${instance.connections === 1 ? "person's connection" : "people's connections"} through it will be disconnected.`
        : "";
    if (!window.confirm(`Delete ${instance.name}?${warning}`)) return;
    setBusy(true);
    try {
      const next = await deleteInstance(await getAccessToken(), instance.id);
      onChanged(next, `Deleted ${instance.name}.`);
    } catch (reason) {
      setError(formatApiError(reason, "Delete failed"));
    } finally {
      setBusy(false);
    }
  }

  const ownApp = draft ? draft.client_id.trim() !== "" : false;
  return (
    <Modal
      title={`${item.name} · scoped connections`}
      onClose={onClose}
      className="h-auto max-h-[92vh] max-w-2xl"
    >
      <div className="space-y-4 overflow-y-auto p-4 text-sm">
        <p className="text-slate-muted">
          Each scoped connection is its own way to connect {item.name}: its own permissions and,
          optionally, your own OAuth app. People pick one when they connect. Without any, they
          use the default ({item.default_scopes.map((s) => scopeLabel(item.scope_options, s)).join(", ")}
          ) through the shared app.
        </p>
        {item.instances.length === 0 ? (
          <p className="rounded-md border border-line px-3 py-4 text-center text-slate-muted">
            No scoped connections yet.
          </p>
        ) : (
          <ul className="divide-y divide-line rounded-md border border-line">
            {item.instances.map((instance) => (
              <li key={instance.id} className="flex items-start justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="font-medium">{instance.name}</p>
                  <p className="text-xs text-slate-muted">
                    {instance.scopes
                      .filter((scope) => !item.required_scopes.includes(scope))
                      .map((scope) => scopeLabel(item.scope_options, scope))
                      .join(", ")}
                  </p>
                  <p className="text-xs text-slate-muted">
                    {instance.client_id ? `Own app ${instance.client_id}` : "Shared app"} ·{" "}
                    {instance.connections} connected
                  </p>
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Edit ${instance.name}`}
                    onClick={() => setDraft(draftFrom(item, instance))}
                  >
                    <PencilIcon />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Delete ${instance.name}`}
                    disabled={busy}
                    onClick={() => void remove(instance)}
                  >
                    <TrashIcon />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {draft ? (
          <fieldset disabled={busy} className="space-y-3 rounded-md border border-line p-3">
            <legend className="px-1 text-xs font-semibold">
              {draft.id ? `Edit ${draft.name}` : "New scoped connection"}
            </legend>
            <div>
              <Label htmlFor="instance-name">Name</Label>
              <Input
                id="instance-name"
                maxLength={80}
                value={draft.name}
                placeholder="Support inbox"
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              />
            </div>
            <div>
              <Label htmlFor="instance-preset">Permissions</Label>
              <div className="mb-2 w-60">
                <Select
                  id="instance-preset"
                  value=""
                  onChange={(event) => {
                    const preset = item.presets.find((p) => p.name === event.target.value);
                    if (preset) setDraft({ ...draft, scopes: [...preset.scopes] });
                  }}
                >
                  <option value="">Apply a preset…</option>
                  {item.presets.map((preset) => (
                    <option key={preset.name} value={preset.name}>
                      {preset.name}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {item.scope_options.map((option) => (
                  <label key={option.scope} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={draft.scopes.includes(option.scope)}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          scopes: event.target.checked
                            ? [...draft.scopes, option.scope]
                            : draft.scopes.filter((scope) => scope !== option.scope),
                        })
                      }
                    />
                    {option.label}
                  </label>
                ))}
              </div>
              <FieldHint>
                Always asked for too: {item.required_scopes.join(", ")} (to know which account was
                connected). None picked: the default permissions.
              </FieldHint>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="instance-client">Client id</Label>
                <Input
                  id="instance-client"
                  value={draft.client_id}
                  maxLength={255}
                  placeholder="Leave empty to use the shared app"
                  onChange={(event) => setDraft({ ...draft, client_id: event.target.value })}
                />
              </div>
              <div>
                <Label htmlFor="instance-secret">Client secret</Label>
                <Input
                  id="instance-secret"
                  type="password"
                  autoComplete="off"
                  disabled={!ownApp}
                  value={draft.client_secret}
                  placeholder={
                    !ownApp ? "Not needed" : draft.has_secret ? "Saved; type to replace" : "Required"
                  }
                  onChange={(event) => setDraft({ ...draft, client_secret: event.target.value })}
                />
              </div>
            </div>
            <FieldHint>
              Leave both empty to use the shared default app. A secret is stored encrypted and is
              never shown again.
            </FieldHint>
            {error ? <p className="text-rose">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button disabled={!draft.name.trim()} onClick={() => void save()}>
                {busy ? "Saving…" : "Save"}
              </Button>
            </div>
          </fieldset>
        ) : (
          <>
            {error ? <p className="text-rose">{error}</p> : null}
            <Button
              variant="secondary"
              icon={<PlusIcon />}
              disabled={item.instances.length >= 10}
              onClick={() => setDraft(draftFrom(item))}
            >
              Add scoped connection
            </Button>
          </>
        )}
      </div>
    </Modal>
  );
}

function PeopleDialog({ item, onClose }: { item: AdminIntegration; onClose: () => void }) {
  const { getAccessToken } = useAgentOsToken();
  const [rows, setRows] = useState<IntegrationConnection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const page = await listIntegrationConnections(await getAccessToken(), item.key);
      setRows(page.items);
    } catch (reason) {
      setError(formatApiError(reason, "Could not load connections"));
    }
  }, [getAccessToken, item.key]);

  useEffect(() => {
    void load();
  }, [load]);

  async function revoke(row: IntegrationConnection) {
    const who = row.user_name || row.user_email || row.user_id || "this person";
    if (!window.confirm(`Disconnect ${who}'s ${item.name} (${row.account_label})?`)) return;
    setBusy(row.id);
    try {
      await revokeIntegrationConnection(await getAccessToken(), row.id);
      setRows((current) => (current ?? []).filter((entry) => entry.id !== row.id));
    } catch (reason) {
      setError(formatApiError(reason, "Disconnect failed"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Modal title={`${item.name} · people`} onClose={onClose} className="h-auto max-h-[92vh] max-w-3xl">
      <div className="space-y-3 overflow-y-auto p-4 text-sm">
        <p className="text-slate-muted">
          Who connected {item.name}. Disconnecting deletes their tokens and asks the provider to
          revoke them; they can connect again.
        </p>
        {error ? <p className="text-rose">{error}</p> : null}
        {rows === null ? (
          <p className="text-slate-muted">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="rounded-md border border-line px-3 py-4 text-center text-slate-muted">
            Nobody has connected {item.name} yet.
          </p>
        ) : (
          <ul className="divide-y divide-line rounded-md border border-line">
            {rows.map((row) => (
              <li key={row.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="truncate font-medium">
                    {row.user_name || row.user_email || row.user_id}
                    <span className="ml-2 font-normal text-slate-muted">{row.account_label}</span>
                  </p>
                  <p className="text-xs text-slate-muted">
                    {row.instance_name} · connected {formatRelative(row.created_at)}
                    {row.last_used_at ? ` · last used ${formatRelative(row.last_used_at)}` : " · not used yet"}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Badge tone={row.status === "active" ? "success" : "warning"}>
                    {row.status === "active" ? "Active" : "Needs reconnect"}
                  </Badge>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy === row.id}
                    onClick={() => void revoke(row)}
                  >
                    Disconnect
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
