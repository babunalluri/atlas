import { useState } from "react";

import { AdminFormDialog } from "@/components/ui/AdminFormDialog";
import { BackLink } from "@/components/ui/BackLink";
import { Badge } from "@/components/ui/Badge";
import { Button, buttonClassName } from "@/components/ui/Button";
import { EditorActions } from "@/components/ui/EditorActions";
import { FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import { CloseIcon, PlusIcon, SaveIcon, TrashIcon } from "@/components/ui/icons";
import { WingAccessTable } from "@/components/users/UserAccess";
import { Link, useRouter } from "@/i18n/navigation";
import { formatApiError } from "@/lib/agentos/client";
import type { UserWingAccess } from "@/lib/api/admin";
import {
  type ApiKey,
  createServiceAccount,
  deleteServiceAccount,
  KEY_ROLE_LABELS,
  type ServiceAccount,
  type ServiceAccountRole,
  SERVICE_ACCOUNT_ROLES,
  updateServiceAccount,
} from "@/lib/api/api-keys";
import { roleBadge } from "@/lib/api/types";
import type { Department, WingSummary } from "@/lib/api/wings";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

type Form = {
  name: string;
  role: ServiceAccountRole;
  departmentId: string | null;
  purpose: string;
  isActive: boolean;
  wingIds: string[];
};

const STATUS_TONE = { active: "success", inactive: "danger", expired: "warning" } as const;

/**
 * A service account: no sign-in, acts only through its API keys, and keeps working when
 * people leave. Create mode sits inside "Create user"; edit mode is the account's page.
 */
export function ServiceAccountEditor({
  mode,
  initial,
  departments = [],
  wings = [],
  wingAccess = null,
  keys = [],
  justCreated = false,
}: {
  mode: "create" | "edit";
  initial?: ServiceAccount;
  departments?: Department[];
  /** Create: the wings to pick from. */
  wings?: WingSummary[];
  /** Edit: every wing with what it gives and whether this account has it. */
  wingAccess?: UserWingAccess[] | null;
  /** Edit: this account's keys. */
  keys?: ApiKey[];
  justCreated?: boolean;
}) {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [account, setAccount] = useState(initial);
  const [form, setForm] = useState<Form>(() => ({
    name: initial?.name ?? "",
    role: initial?.role ?? "end_user",
    departmentId: initial?.departmentId ?? null,
    purpose: initial?.purpose ?? "",
    isActive: initial?.isActive ?? true,
    wingIds: initial?.wingIds ?? [],
  }));
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [notice, setNotice] = useState<{ tone: "error" | "ok"; text: string } | null>(
    justCreated ? { tone: "ok", text: "Service account created. Make a key so it can call the API." } : null,
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const roleHint = SERVICE_ACCOUNT_ROLES.find((option) => option.value === form.role)?.hint;

  function set<K extends keyof Form>(key: K, value: Form[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function save() {
    if (!form.name.trim()) {
      setNotice({ tone: "error", text: "Name is required" });
      return;
    }
    setBusy("save");
    setNotice(null);
    try {
      const token = await getAccessToken();
      if (mode === "create") {
        const created = await createServiceAccount(token, {
          name: form.name.trim(),
          role: form.role,
          departmentId: form.departmentId,
          purpose: form.purpose.trim(),
          wingIds: form.wingIds,
        });
        router.push(`/admin/service-accounts/${created.id}?created=1`);
        return;
      }
      if (!account) return;
      const saved = await updateServiceAccount(token, account.id, {
        name: form.name.trim(),
        role: form.role,
        departmentId: form.departmentId,
        purpose: form.purpose.trim(),
        isActive: form.isActive,
        wingIds: form.wingIds,
      });
      setAccount(saved);
      setNotice({ tone: "ok", text: "Saved" });
    } catch (reason) {
      setNotice({ tone: "error", text: formatApiError(reason) });
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!account) return;
    setBusy("delete");
    try {
      await deleteServiceAccount(await getAccessToken(), account.id);
      router.push("/admin/users?type=service");
    } catch (reason) {
      setNotice({ tone: "error", text: formatApiError(reason) });
      setBusy(null);
      setConfirmDelete(false);
    }
  }

  const details = (
    <section className="rounded-xl border border-line bg-raised/40 p-3" aria-label="Service account details">
      <div className="grid gap-2.5 sm:grid-cols-2">
        <div>
          <Label htmlFor="sa-name" hint={form.name.trim() ? handleFor(form.name) : "e.g. Billing sync"}>
            Name
          </Label>
          <Input id="sa-name" value={form.name} onChange={(event) => set("name", event.target.value)} />
        </div>
        <div>
          <Label htmlFor="sa-department">Department</Label>
          <Select
            id="sa-department"
            value={form.departmentId ?? ""}
            onChange={(event) => set("departmentId", event.target.value || null)}
          >
            <option value="">No department</option>
            {departments.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="sa-role">Permissions</Label>
          <Select
            id="sa-role"
            value={form.role}
            onChange={(event) => set("role", event.target.value as ServiceAccountRole)}
          >
            {SERVICE_ACCOUNT_ROLES.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
          <FieldHint>{roleHint} Its keys can't have more.</FieldHint>
        </div>
        {mode === "edit" ? (
          <div>
            <Label htmlFor="sa-status">Status</Label>
            <Select
              id="sa-status"
              value={form.isActive ? "active" : "disabled"}
              onChange={(event) => set("isActive", event.target.value === "active")}
            >
              <option value="active">Active</option>
              <option value="disabled">Disabled</option>
            </Select>
            <FieldHint>Disabled stops every key of this account at once.</FieldHint>
          </div>
        ) : null}
        <div className="sm:col-span-2">
          <Label htmlFor="sa-purpose" hint="What it is for">
            Purpose
          </Label>
          <Textarea
            id="sa-purpose"
            value={form.purpose}
            maxLength={500}
            onChange={(event) => set("purpose", event.target.value)}
          />
        </div>
      </div>
    </section>
  );

  const banner = notice ? (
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
  ) : null;

  if (mode === "create") {
    return (
      <div className="space-y-4">
        {banner}
        {details}
        <WingPicker wings={wings} selected={form.wingIds} onChange={(ids) => set("wingIds", ids)} />
        <div className="flex justify-end">
          <Button variant="accent" size="sm" icon={<PlusIcon />} disabled={busy !== null} onClick={() => void save()}>
            {busy === "save" ? "Creating…" : "Create service account"}
          </Button>
        </div>
      </div>
    );
  }

  if (!account) return null;
  const badge = roleBadge(account.role);
  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-1.5">
            <BackLink href="/admin/users?type=service" label="Back to users" />
            <h1 className="min-w-0 truncate py-0.5 font-display text-2xl font-semibold leading-snug tracking-tight">
              {account.name}
            </h1>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-muted">
            <Badge tone={account.isActive ? "success" : "danger"}>
              {account.isActive ? "active" : "disabled"}
            </Badge>
            <Badge tone={badge.tone}>{badge.label}</Badge>
            <span>
              {["Service account", account.handle, account.departmentName].filter(Boolean).join(" · ")}
            </span>
            <span>
              {account.lastUsedAt ? `Last used ${formatRelative(account.lastUsedAt)}` : "Never used"}
            </span>
          </div>
        </div>
        <EditorActions>
          <Button
            variant="secondary"
            size="sm"
            icon={<TrashIcon />}
            disabled={busy !== null}
            onClick={() => setConfirmDelete(true)}
          >
            Delete
          </Button>
          <Button variant="accent" size="sm" icon={<SaveIcon />} disabled={busy !== null} onClick={() => void save()}>
            {busy === "save" ? "Saving…" : "Save"}
          </Button>
        </EditorActions>
      </header>

      {banner}
      {details}

      {wingAccess ? (
        <WingAccessTable rows={wingAccess} selected={form.wingIds} onChange={(ids) => set("wingIds", ids)} />
      ) : null}

      <section className="rounded-xl border border-line bg-raised/40 p-3" aria-labelledby="sa-keys-title">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 id="sa-keys-title" className="text-sm font-semibold">
              API keys
            </h2>
            <p className="text-xs text-slate-muted">
              It acts only through these. They keep working when people leave.
            </p>
          </div>
          <Link
            href={`/admin/api-keys?new=1&account=${account.id}`}
            className={cn(buttonClassName({ variant: "secondary", size: "sm" }), !account.isActive && "pointer-events-none opacity-50")}
            aria-disabled={!account.isActive}
          >
            <PlusIcon /> Create key
          </Link>
        </div>
        {keys.length === 0 ? (
          <p className="text-sm text-slate-muted">No keys yet.</p>
        ) : (
          <ul aria-label="Keys" className="divide-y divide-line rounded-md border border-line">
            {keys.map((key) => (
              <li key={key.id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 flex-1 truncate font-medium">{key.description}</span>
                <span className="mono-cell text-xs text-slate-muted">{key.keyPrefix}</span>
                <Badge tone="neutral">{KEY_ROLE_LABELS[key.role]}</Badge>
                {key.readOnly ? <Badge tone="info">Read only</Badge> : null}
                <Badge tone={STATUS_TONE[key.status]}>{key.status}</Badge>
                <span className="text-xs text-slate-muted">
                  {key.expiresAt ? `Expires ${new Date(key.expiresAt).toLocaleDateString()}` : "Never expires"}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-xs">
          <Link href="/admin/api-keys" className="text-teal hover:text-teal-bright">
            Manage keys on API Keys
          </Link>
        </p>
      </section>

      {confirmDelete ? (
        <AdminFormDialog
          title="Delete service account"
          subtitle={`Delete ${account.name}? Its ${account.keys === 1 ? "key stops" : `${account.keys} keys stop`} working and ${account.keys === 1 ? "is" : "are"} deleted, and its wing access goes. Its activities stay. This cannot be undone.`}
          titleId="delete-service-account-title"
          showCloseButton
          className="max-w-md"
          onClose={busy ? () => undefined : () => setConfirmDelete(false)}
        >
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="sm" icon={<CloseIcon />} disabled={busy !== null} onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button variant="danger" size="sm" icon={<TrashIcon />} disabled={busy !== null} onClick={() => void remove()}>
              {busy === "delete" ? "Deleting…" : "Delete"}
            </Button>
          </div>
        </AdminFormDialog>
      ) : null}
    </div>
  );
}

function handleFor(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `svc-${slug || "account"}`;
}

function WingPicker({
  wings,
  selected,
  onChange,
}: {
  wings: WingSummary[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  if (wings.length === 0) return null;
  const all = selected.length === wings.length;
  return (
    <section className="rounded-xl border border-line bg-raised/40 p-3" aria-labelledby="sa-wings-title">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div>
          <h2 id="sa-wings-title" className="text-sm font-semibold">
            Assign wings
          </h2>
          <p className="text-xs text-slate-muted">Its keys reach these wings' teams, flows and tools.</p>
        </div>
        <Button size="sm" variant="secondary" onClick={() => onChange(all ? [] : wings.map((wing) => wing.id))}>
          {all ? "Clear all" : "Select all"}
        </Button>
      </div>
      <ul className="max-h-72 divide-y divide-line overflow-y-auto rounded-md border border-line">
        {wings.map((wing) => (
          <li key={wing.id}>
            <label className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 hover:bg-mist/60">
              <input
                type="checkbox"
                className="size-3.5 accent-teal"
                checked={selected.includes(wing.id)}
                onChange={() =>
                  onChange(
                    selected.includes(wing.id)
                      ? selected.filter((id) => id !== wing.id)
                      : [...selected, wing.id],
                  )
                }
              />
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{wing.name}</span>
              {wing.status !== "active" ? <Badge tone="warning">{wing.status}</Badge> : null}
            </label>
          </li>
        ))}
      </ul>
    </section>
  );
}
