import { useMemo, useState } from "react";

import { ApiBuilder } from "@/components/api-keys/ApiBuilder";
import { AdminFormDialog } from "@/components/ui/AdminFormDialog";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldHint, Input, Label, Select } from "@/components/ui/Field";
import {
  CloseIcon,
  CopyIcon,
  HistoryIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SaveIcon,
  TrashIcon,
} from "@/components/ui/icons";
import { Link } from "@/i18n/navigation";
import { formatApiError } from "@/lib/agentos/client";
import {
  type ApiKey,
  createApiKey,
  deleteApiKey,
  EXPIRING_SOON_DAYS,
  extendApiKey,
  KEY_ROLE_LABELS,
  keyCounts,
  type KeyRole,
  type KeySubject,
  revokeApiKey,
  updateApiKey,
} from "@/lib/api/api-keys";
import type { WingSummary } from "@/lib/api/wings";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

type StatusFilter = "all" | "active" | "expiring" | "expired" | "inactive";

const STATUS_TONE = { active: "success", inactive: "danger", expired: "warning" } as const;
const DAY = 24 * 60 * 60 * 1000;

function expiringSoon(key: ApiKey, now = Date.now()): boolean {
  return (
    key.status === "active" &&
    key.expiresAt !== null &&
    new Date(key.expiresAt).getTime() <= now + EXPIRING_SOON_DAYS * DAY
  );
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleDateString() : "Never";
}

export function ApiKeyList({
  initialKeys,
  subjects,
  wings,
  startNew = false,
  startAccountId = null,
}: {
  initialKeys: ApiKey[];
  subjects: KeySubject[];
  wings: WingSummary[];
  startNew?: boolean;
  startAccountId?: string | null;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [keys, setKeys] = useState(initialKeys);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [creating, setCreating] = useState(startNew);
  // Opened from a service account's "Create key": only the first dialog starts on it.
  const [preselect, setPreselect] = useState<string | null>(startAccountId);
  const [editing, setEditing] = useState<ApiKey | null>(null);
  const [extending, setExtending] = useState<ApiKey | null>(null);
  const [deleting, setDeleting] = useState<ApiKey | null>(null);
  const [fresh, setFresh] = useState<{ key: string; description: string } | null>(null);
  const [notice, setNotice] = useState<{ tone: "error" | "ok"; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const counts = keyCounts(keys);

  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return keys.filter((key) => {
      if (status === "expiring" && !expiringSoon(key)) return false;
      if (status !== "all" && status !== "expiring" && key.status !== status) return false;
      if (!needle) return true;
      return [key.description, key.keyPrefix, key.actsAs, key.actsAsDetail]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [keys, q, status]);

  function replace(saved: ApiKey) {
    setKeys((current) => current.map((key) => (key.id === saved.id ? saved : key)));
  }

  async function toggle(key: ApiKey) {
    setBusyId(key.id);
    setNotice(null);
    try {
      const token = await getAccessToken();
      const saved =
        key.status === "inactive"
          ? await updateApiKey(token, key.id, { isActive: true })
          : await revokeApiKey(token, key.id);
      replace(saved);
      setNotice({
        tone: "ok",
        text: saved.status === "inactive" ? `${key.description} is turned off` : `${key.description} is on again`,
      });
    } catch (reason) {
      setNotice({ tone: "error", text: formatApiError(reason) });
    } finally {
      setBusyId(null);
    }
  }

  const counters: Array<[string, number]> = [
    ["Total keys", counts.total],
    ["Active", counts.active],
    ["Expiring soon", counts.expiringSoon],
    ["Expired", counts.expired],
  ];

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">API keys</h1>
          <p className="mt-0.5 max-w-2xl text-sm text-slate-muted">
            Keys for the API. A personal key acts as you and stops when you leave; a service
            account&apos;s keys outlive people. A key never has more access than who it acts as.
          </p>
        </div>
        <Button variant="accent" size="sm" icon={<PlusIcon />} onClick={() => setCreating(true)}>
          Create API key
        </Button>
      </header>

      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="Key counts">
        {counters.map(([label, value]) => (
          <div key={label} className="rounded-xl border border-line bg-raised/40 px-3 py-2">
            <dt className="th-label">{label}</dt>
            <dd className="font-display text-xl font-semibold">{value}</dd>
          </div>
        ))}
      </dl>

      {fresh ? <NewKeyNotice fresh={fresh} onClose={() => setFresh(null)} /> : null}
      {notice ? (
        <p
          role={notice.tone === "error" ? "alert" : "status"}
          className={
            notice.tone === "error"
              ? "rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose"
              : "rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm"
          }
        >
          {notice.text}
        </p>
      ) : null}

      <section className="table-shell rounded-xl">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <Input
            value={q}
            aria-label="Search keys"
            placeholder="Search description, key prefix or who it acts as…"
            className="min-w-[220px] flex-1"
            onChange={(event) => setQ(event.target.value)}
          />
          <div className="w-44">
            <Select
              aria-label="Status"
              value={status}
              onChange={(event) => setStatus(event.target.value as StatusFilter)}
            >
              <option value="all">Any status</option>
              <option value="active">Active</option>
              <option value="expiring">Expiring soon</option>
              <option value="expired">Expired</option>
              <option value="inactive">Turned off</option>
            </Select>
          </div>
        </div>
        <div className="hidden border-b border-line px-4 py-2 md:block">
          <div className="grid grid-cols-[1.3fr_1fr_1.1fr_0.8fr_0.7fr_0.6fr_0.7fr_132px] gap-3 th-label">
            <span>Description</span>
            <span>Key prefix</span>
            <span>Acts as</span>
            <span>Permissions</span>
            <span>Expires</span>
            <span>Status</span>
            <span>Last used</span>
            <span className="text-right">Actions</span>
          </div>
        </div>
        {visible.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-slate-muted">
            {keys.length === 0 ? "No API keys yet." : "No keys match."}
          </p>
        ) : (
          <ul aria-label="API keys">
            {visible.map((key) => (
              <li key={key.id} className="border-b border-line/60 last:border-0">
                <div className="grid items-center gap-3 px-4 py-2.5 md:grid-cols-[1.3fr_1fr_1.1fr_0.8fr_0.7fr_0.6fr_0.7fr_132px]">
                  <p className="truncate text-sm font-medium">{key.description}</p>
                  <p className="mono-cell truncate text-xs text-slate-muted">{key.keyPrefix}</p>
                  <div className="min-w-0">
                    {key.subjectType === "service_account" && key.subjectFound ? (
                      <Link
                        href={`/admin/service-accounts/${key.subjectId}`}
                        className="block truncate text-sm text-teal hover:text-teal-bright"
                      >
                        {key.actsAs}
                      </Link>
                    ) : (
                      <p className="truncate text-sm">{key.actsAs}</p>
                    )}
                    <p className="truncate text-xs text-slate-muted">
                      {key.subjectType === "service_account" ? "Service account" : "Personal"}
                      {key.actsAsDetail ? ` · ${key.actsAsDetail}` : ""}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <Badge tone="neutral">{KEY_ROLE_LABELS[key.role]}</Badge>
                    {key.readOnly ? <Badge tone="info">Read only</Badge> : null}
                    {key.mcp ? <Badge tone="info">MCP</Badge> : null}
                  </div>
                  <p className={cn("text-sm", expiringSoon(key) ? "text-amber" : "text-slate-muted")}>
                    {formatDate(key.expiresAt)}
                  </p>
                  <div>
                    <Badge tone={STATUS_TONE[key.status]}>{key.status}</Badge>
                  </div>
                  <p className="mono-cell text-xs text-slate-muted">
                    {key.lastUsedAt ? formatRelative(key.lastUsedAt) : "Never"}
                  </p>
                  <div className="flex justify-end gap-1">
                    <Button variant="ghost" size="icon" aria-label={`Edit ${key.description}`} title="Edit" onClick={() => setEditing(key)}>
                      <PencilIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Extend ${key.description}`}
                      title={key.expiresAt ? "Extend expiry" : "Never expires"}
                      disabled={!key.expiresAt}
                      onClick={() => setExtending(key)}
                    >
                      <HistoryIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`${key.status === "inactive" ? "Turn on" : "Turn off"} ${key.description}`}
                      title={key.status === "inactive" ? "Turn on" : "Turn off"}
                      disabled={busyId === key.id || (key.status === "inactive" && !key.subjectFound)}
                      onClick={() => void toggle(key)}
                    >
                      {key.status === "inactive" ? <PlayIcon /> : <PauseIcon />}
                    </Button>
                    <Button variant="danger" size="icon" aria-label={`Delete ${key.description}`} title="Delete" onClick={() => setDeleting(key)}>
                      <TrashIcon />
                    </Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <ApiBuilder keys={keys.filter((key) => key.status === "active")} wings={wings} />

      {creating ? (
        <CreateKeyDialog
          subjects={subjects}
          startAccountId={preselect}
          onClose={() => {
            setCreating(false);
            setPreselect(null);
          }}
          onCreated={(created) => {
            setPreselect(null);
            const { key, ...row } = created;
            setKeys((current) => [row, ...current]);
            setFresh({ key, description: row.description });
            setCreating(false);
            setNotice(null);
          }}
        />
      ) : null}
      {editing ? (
        <EditKeyDialog
          apiKey={editing}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            replace(saved);
            setEditing(null);
            setNotice({ tone: "ok", text: `Saved ${saved.description}` });
          }}
        />
      ) : null}
      {extending ? (
        <ExtendKeyDialog
          apiKey={extending}
          onClose={() => setExtending(null)}
          onSaved={(saved) => {
            replace(saved);
            setExtending(null);
            setNotice({ tone: "ok", text: `${saved.description} now expires ${formatDate(saved.expiresAt)}` });
          }}
        />
      ) : null}
      {deleting ? (
        <DeleteKeyDialog
          apiKey={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setKeys((current) => current.filter((key) => key.id !== deleting.id));
            setNotice({ tone: "ok", text: `${deleting.description} was deleted` });
            setDeleting(null);
          }}
        />
      ) : null}
    </div>
  );
}

function NewKeyNotice({
  fresh,
  onClose,
}: {
  fresh: { key: string; description: string };
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div role="status" className="space-y-1.5 rounded-md border border-teal/30 bg-teal/10 px-3 py-2 text-sm">
      <div className="flex items-start justify-between gap-2">
        <p>
          Copy the key for <strong>{fresh.description}</strong> now. It is shown only this once;
          Atlas keeps only a fingerprint of it.
        </p>
        <button type="button" aria-label="Close" onClick={onClose} className="text-slate-muted hover:text-ink">
          <CloseIcon />
        </button>
      </div>
      <div className="flex items-center gap-2">
        <Input readOnly value={fresh.key} aria-label="New API key" className="font-mono text-xs" />
        <Button
          variant="secondary"
          size="sm"
          icon={<CopyIcon />}
          onClick={() => {
            void navigator.clipboard?.writeText(fresh.key).then(() => setCopied(true));
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <FieldHint>Keep it in a secret store; send it as &quot;Authorization: Bearer …&quot;.</FieldHint>
    </div>
  );
}

function DialogButtons({
  busy,
  onClose,
  label,
  busyLabel,
  icon,
  disabled = false,
  danger = false,
}: {
  busy: boolean;
  onClose: () => void;
  label: string;
  busyLabel: string;
  icon: React.ReactNode;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <div className="flex justify-end gap-2 pt-1">
      <Button type="button" variant="secondary" size="sm" icon={<CloseIcon />} disabled={busy} onClick={onClose}>
        Cancel
      </Button>
      <Button type="submit" variant={danger ? "danger" : "accent"} size="sm" icon={icon} disabled={busy || disabled}>
        {busy ? busyLabel : label}
      </Button>
    </div>
  );
}

function RoleSelect({
  id,
  value,
  allowed,
  onChange,
}: {
  id: string;
  value: KeyRole;
  allowed: KeyRole[];
  onChange: (role: KeyRole) => void;
}) {
  return (
    <>
      <Select id={id} value={value} onChange={(event) => onChange(event.target.value as KeyRole)}>
        {allowed.map((role) => (
          <option key={role} value={role}>
            {KEY_ROLE_LABELS[role]}
          </option>
        ))}
      </Select>
      <FieldHint>Only what its owner has. App access runs the wings, teams and flows they are given.</FieldHint>
    </>
  );
}

function Checkbox({
  id,
  checked,
  onChange,
  label,
  hint,
}: {
  id: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  label: string;
  hint: string;
}) {
  return (
    <label htmlFor={id} className="flex cursor-pointer items-start gap-2 text-sm">
      <input
        id={id}
        type="checkbox"
        className="mt-0.5 size-3.5 accent-teal"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>
        <span className="block font-medium">{label}</span>
        <span className="block text-xs text-slate-muted">{hint}</span>
      </span>
    </label>
  );
}

function CreateKeyDialog({
  subjects,
  startAccountId,
  onClose,
  onCreated,
}: {
  subjects: KeySubject[];
  startAccountId: string | null;
  onClose: () => void;
  onCreated: (created: ApiKey & { key: string }) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const me = subjects.find((subject) => subject.kind === "personal") ?? null;
  const accounts = subjects.filter((subject) => subject.kind === "service_account" && subject.isActive);
  const [kind, setKind] = useState<"personal" | "service_account">(
    startAccountId || !me ? "service_account" : "personal",
  );
  const [accountId, setAccountId] = useState(
    accounts.find((account) => account.id === startAccountId)?.id ?? accounts[0]?.id ?? "",
  );
  const [description, setDescription] = useState("");
  const [role, setRole] = useState<KeyRole>("end_user");
  const [readOnly, setReadOnly] = useState(false);
  const [mcp, setMcp] = useState(false);
  const [days, setDays] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const subject = kind === "personal" ? me : accounts.find((account) => account.id === accountId) ?? null;
  const allowed = subject?.allowedRoles ?? ["end_user"];

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!description.trim()) return setError("Description is required");
    if (!subject) return setError("Choose who the key acts as");
    const expires = days.trim() ? Number(days) : null;
    if (expires !== null && (!Number.isInteger(expires) || expires < 1 || expires > 3650)) {
      return setError("Expires in must be a whole number of days, 1 to 3650");
    }
    setBusy(true);
    setError(null);
    try {
      onCreated(
        await createApiKey(await getAccessToken(), {
          kind,
          serviceAccountId: kind === "service_account" ? accountId : null,
          description: description.trim(),
          role: allowed.includes(role) ? role : "end_user",
          readOnly,
          mcp,
          expiresInDays: expires,
        }),
      );
    } catch (reason) {
      setError(formatApiError(reason));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog title="Create API key" titleId="create-key-title" showCloseButton className="max-w-lg" onClose={busy ? () => undefined : onClose}>
      <form className="space-y-3" onSubmit={(event) => void submit(event)}>
        <fieldset className="grid gap-2 sm:grid-cols-2">
          <legend className="th-label mb-1.5">Key type</legend>
          {(
            [
              ["personal", "Personal", "Acts as you. Stops when you leave this workspace."],
              ["service_account", "Service account", "Outlives people. Disable the account to stop its keys."],
            ] as const
          ).map(([value, label, hint]) => (
            <label
              key={value}
              className={cn(
                "flex cursor-pointer gap-2 rounded-lg border px-3 py-2 transition",
                kind === value ? "border-teal bg-teal/10" : "border-line hover:bg-mist/60",
                value === "personal" && !me && "pointer-events-none opacity-50",
              )}
            >
              <input
                type="radio"
                name="key-type"
                className="mt-1 accent-teal"
                checked={kind === value}
                disabled={value === "personal" && !me}
                onChange={() => setKind(value)}
              />
              <span>
                <span className="block text-sm font-medium">{label}</span>
                <span className="block text-xs text-slate-muted">{hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {kind === "service_account" ? (
          <div>
            <Label htmlFor="key-account">Service account</Label>
            {accounts.length === 0 ? (
              <p className="text-sm text-slate-muted">
                No service accounts yet.{" "}
                <Link href="/admin/users/new?type=service" className="text-teal hover:text-teal-bright">
                  Create one
                </Link>
              </p>
            ) : (
              <Select id="key-account" value={accountId} onChange={(event) => setAccountId(event.target.value)}>
                {accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name}
                  </option>
                ))}
              </Select>
            )}
          </div>
        ) : null}
        <div>
          <Label htmlFor="key-description">Description</Label>
          <Input
            id="key-description"
            value={description}
            maxLength={255}
            placeholder="e.g. Nightly billing sync"
            onChange={(event) => setDescription(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="key-role">Permissions</Label>
          <RoleSelect id="key-role" value={allowed.includes(role) ? role : "end_user"} allowed={allowed} onChange={setRole} />
        </div>
        <Checkbox id="key-read-only" checked={readOnly} onChange={setReadOnly} label="Read only" hint="GET requests only: it can't run anything or change anything." />
        <Checkbox id="key-mcp" checked={mcp} onChange={setMcp} label="MCP access" hint="May use this workspace's MCP server (when it is turned on)." />
        <div>
          <Label htmlFor="key-expires" hint="Leave empty for a key that never expires">
            Expires in (days)
          </Label>
          <Input id="key-expires" inputMode="numeric" value={days} onChange={(event) => setDays(event.target.value)} />
        </div>
        {error ? <p role="alert" className="text-sm text-rose">{error}</p> : null}
        <DialogButtons busy={busy} onClose={onClose} label="Create key" busyLabel="Creating…" icon={<PlusIcon />} disabled={!subject} />
      </form>
    </AdminFormDialog>
  );
}

function toDateInput(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function EditKeyDialog({
  apiKey,
  onClose,
  onSaved,
}: {
  apiKey: ApiKey;
  onClose: () => void;
  onSaved: (saved: ApiKey) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [description, setDescription] = useState(apiKey.description);
  const [role, setRole] = useState<KeyRole>(apiKey.role);
  const [readOnly, setReadOnly] = useState(apiKey.readOnly);
  const [mcp, setMcp] = useState(apiKey.mcp);
  const [expires, setExpires] = useState(toDateInput(apiKey.expiresAt));
  const [active, setActive] = useState(apiKey.status !== "inactive");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const allowed = apiKey.allowedRoles.length ? apiKey.allowedRoles : (["end_user"] as KeyRole[]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!description.trim()) return setError("Description is required");
    let expiresAt: string | null | undefined;
    if (expires !== toDateInput(apiKey.expiresAt)) {
      if (!expires) expiresAt = null;
      else {
        // The end of the chosen day, in the admin's time zone.
        const end = new Date(`${expires}T23:59:59`);
        if (end.getTime() <= Date.now()) return setError("The expiry must be in the future");
        expiresAt = end.toISOString();
      }
    }
    setBusy(true);
    setError(null);
    try {
      onSaved(
        await updateApiKey(await getAccessToken(), apiKey.id, {
          description: description.trim(),
          role: role !== apiKey.role ? role : undefined,
          readOnly,
          mcp,
          expiresAt,
          isActive: active,
        }),
      );
    } catch (reason) {
      setError(formatApiError(reason));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog
      title="Edit API key"
      subtitle={`${apiKey.keyPrefix} · acts as ${apiKey.actsAs}`}
      titleId="edit-key-title"
      showCloseButton
      className="max-w-lg"
      onClose={busy ? () => undefined : onClose}
    >
      <form className="space-y-3" onSubmit={(event) => void submit(event)}>
        <div>
          <Label htmlFor="edit-key-description">Description</Label>
          <Input id="edit-key-description" value={description} maxLength={255} onChange={(event) => setDescription(event.target.value)} />
        </div>
        <div>
          <Label htmlFor="edit-key-role">Permissions</Label>
          <RoleSelect
            id="edit-key-role"
            value={role}
            allowed={allowed.includes(role) ? allowed : [role, ...allowed]}
            onChange={setRole}
          />
        </div>
        <Checkbox id="edit-key-read-only" checked={readOnly} onChange={setReadOnly} label="Read only" hint="GET requests only." />
        <Checkbox id="edit-key-mcp" checked={mcp} onChange={setMcp} label="MCP access" hint="May use this workspace's MCP server." />
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="edit-key-expires" hint="Empty: never">
              Expires at
            </Label>
            <Input id="edit-key-expires" type="date" value={expires} onChange={(event) => setExpires(event.target.value)} />
          </div>
          <div>
            <Label htmlFor="edit-key-status">Status</Label>
            <Select id="edit-key-status" value={active ? "active" : "inactive"} onChange={(event) => setActive(event.target.value === "active")}>
              <option value="active">Active</option>
              <option value="inactive">Turned off</option>
            </Select>
          </div>
        </div>
        {error ? <p role="alert" className="text-sm text-rose">{error}</p> : null}
        <DialogButtons busy={busy} onClose={onClose} label="Save" busyLabel="Saving…" icon={<SaveIcon />} />
      </form>
    </AdminFormDialog>
  );
}

function ExtendKeyDialog({
  apiKey,
  onClose,
  onSaved,
}: {
  apiKey: ApiKey;
  onClose: () => void;
  onSaved: (saved: ApiKey) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [days, setDays] = useState("30");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const value = Number(days);
    if (!Number.isInteger(value) || value < 1) return setError("Must be at least 1 day");
    if (value > 3650) return setError("At most 3650 days");
    setBusy(true);
    setError(null);
    try {
      onSaved(await extendApiKey(await getAccessToken(), apiKey.id, value));
    } catch (reason) {
      setError(formatApiError(reason));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog
      title="Extend expiry"
      subtitle={`${apiKey.keyPrefix} · expires ${formatDate(apiKey.expiresAt)}`}
      titleId="extend-key-title"
      showCloseButton
      className="max-w-sm"
      onClose={busy ? () => undefined : onClose}
    >
      <form className="space-y-3" onSubmit={(event) => void submit(event)}>
        <div>
          <Label htmlFor="extend-days">Additional days</Label>
          <Input id="extend-days" inputMode="numeric" value={days} onChange={(event) => setDays(event.target.value)} />
          <FieldHint>Added to the current expiry, or to today if it has already expired.</FieldHint>
        </div>
        {error ? <p role="alert" className="text-sm text-rose">{error}</p> : null}
        <DialogButtons busy={busy} onClose={onClose} label="Extend" busyLabel="Extending…" icon={<HistoryIcon />} />
      </form>
    </AdminFormDialog>
  );
}

function DeleteKeyDialog({
  apiKey,
  onClose,
  onDeleted,
}: {
  apiKey: ApiKey;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      await deleteApiKey(await getAccessToken(), apiKey.id);
      onDeleted();
    } catch (reason) {
      setError(formatApiError(reason));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog
      title="Delete API key"
      subtitle={`Delete ${apiKey.description} (${apiKey.keyPrefix})? Anything using it stops working at once. This action cannot be undone.`}
      titleId="delete-key-title"
      showCloseButton
      className="max-w-md"
      onClose={busy ? () => undefined : onClose}
    >
      <form onSubmit={(event) => void submit(event)}>
        {error ? <p role="alert" className="mb-2 text-sm text-rose">{error}</p> : null}
        <DialogButtons busy={busy} onClose={onClose} label="Delete" busyLabel="Deleting…" icon={<TrashIcon />} danger />
      </form>
    </AdminFormDialog>
  );
}
