import { useLocale } from "use-intl";
import { useMemo, useState } from "react";

import { PlatformAuditLog } from "@/components/platform/PlatformAuditLog";
import { AdminFormDialog } from "@/components/ui/AdminFormDialog";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, FieldHint, Input, Label } from "@/components/ui/Field";
import {
  ExternalLinkIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SettingsGearIcon,
} from "@/components/ui/icons";
import { Link } from "@/i18n/navigation";
import { formatApiError } from "@/lib/agentos/client";
import { enterPlatformTenant } from "@/lib/api/admin";
import {
  createOrganization,
  organizationSummary,
  updateOrganization,
  type Organization,
  type OrganizationSummary,
} from "@/lib/api/organizations";
import type { PlatformAuditEvent, PlatformTenant } from "@/lib/api/types";
import {
  PLATFORM_TENANT_COOKIE,
  PLATFORM_TENANT_NAME_COOKIE,
} from "@/lib/auth/access-context";
import { ORG_ADMIN_HREF } from "@/lib/auth/desk-admin";
import { localePrefixedPath } from "@/lib/auth/post-login";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

type Dialog = { mode: "create" } | { mode: "rename"; org: Organization } | null;

/** Every organization on the platform (platform admins only). */
export function OrganizationsList({
  initialOrganizations,
  initialSummary,
  tenants,
  audit,
}: {
  initialOrganizations: Organization[];
  initialSummary: OrganizationSummary;
  tenants: PlatformTenant[];
  audit: PlatformAuditEvent[];
}) {
  const { getAccessToken } = useAgentOsToken();
  const locale = useLocale();
  const [orgs, setOrgs] = useState(initialOrganizations);
  const [summary, setSummary] = useState(initialSummary);
  const [q, setQ] = useState("");
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const needle = q.trim().toLowerCase();
  const rows = useMemo(
    () =>
      orgs.filter(
        (org) =>
          !needle || org.name.toLowerCase().includes(needle) || org.slug.includes(needle),
      ),
    [orgs, needle],
  );

  async function refreshSummary() {
    setSummary(await organizationSummary(await getAccessToken()));
  }

  function replace(org: Organization) {
    setOrgs((current) => current.map((other) => (other.id === org.id ? org : other)));
  }

  async function toggleActive(org: Organization) {
    setBusyId(org.id);
    setError(null);
    try {
      const updated = await updateOrganization(await getAccessToken(), org.id, {
        isActive: !org.isActive,
      });
      replace(updated);
      setNotice(`${updated.name} is now ${updated.isActive ? "active" : "inactive"}`);
      await refreshSummary();
    } catch (reason) {
      setError(formatApiError(reason, "Could not change the organization"));
    } finally {
      setBusyId(null);
    }
  }

  async function openWorkspace(org: Organization) {
    setBusyId(org.id);
    setError(null);
    try {
      await enterPlatformTenant(await getAccessToken(), org.id);
      document.cookie = `${PLATFORM_TENANT_COOKIE}=${org.id}; Path=/; SameSite=Lax`;
      document.cookie = `${PLATFORM_TENANT_NAME_COOKIE}=${encodeURIComponent(org.name)}; Path=/; SameSite=Lax`;
      window.location.assign(localePrefixedPath(locale, ORG_ADMIN_HREF));
    } catch (reason) {
      setError(formatApiError(reason, "Could not open that workspace"));
      setBusyId(null);
    }
  }

  const counters: Array<{ label: string; value: number }> = [
    { label: "Total organizations", value: summary.total },
    { label: "Active", value: summary.active },
    { label: "Inactive", value: summary.inactive },
    { label: "Total members", value: summary.members },
  ];

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Organizations</h1>
          <p className="mt-0.5 max-w-3xl text-sm text-slate-muted">
            Every customer organization on this platform: its people, sign-in, embedding,
            features and wallet.
          </p>
        </div>
        <Button variant="accent" size="sm" icon={<PlusIcon />} onClick={() => setDialog({ mode: "create" })}>
          New organization
        </Button>
      </header>

      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4" aria-label="Organization counts">
        {counters.map((item) => (
          <div key={item.label} className="rounded-xl border border-line bg-raised/40 px-4 py-3">
            <dt className="th-label">{item.label}</dt>
            <dd className="mt-1 font-display text-2xl font-semibold">{item.value.toLocaleString()}</dd>
          </div>
        ))}
      </dl>

      {notice ? (
        <p role="status" className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm">
          {notice}
        </p>
      ) : null}
      {error ? <FieldError message={error} /> : null}

      <section className="table-shell rounded-xl">
        <div className="border-b border-line px-4 py-3">
          <Input
            value={q}
            aria-label="Search organizations"
            placeholder="Search organizations…"
            onChange={(event) => setQ(event.target.value)}
          />
        </div>
        <div className="hidden border-b border-line px-4 py-2 md:block">
          <div className="grid grid-cols-[1.6fr_0.6fr_0.7fr_0.8fr_auto] gap-3 th-label">
            <span>Organization</span>
            <span>Members</span>
            <span>Status</span>
            <span>Created</span>
            <span className="text-right">Actions</span>
          </div>
        </div>
        {rows.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-slate-muted">No organizations match.</p>
        ) : (
          <ul aria-label="Organizations">
            {rows.map((org) => (
              <li key={org.id} className="border-b border-line/60 last:border-0">
                <div className="grid items-center gap-3 px-4 py-2.5 md:grid-cols-[1.6fr_0.6fr_0.7fr_0.8fr_auto]">
                  <div className="min-w-0">
                    <Link
                      href={`/admin/organizations/${org.id}`}
                      className="font-medium text-ink hover:underline"
                    >
                      {org.name}
                    </Link>
                    <p className="mono-cell truncate text-xs text-slate-muted">/{org.slug}</p>
                  </div>
                  <span className="text-sm">{org.members.toLocaleString()}</span>
                  <span>
                    <Badge tone={org.isActive ? "success" : "neutral"} dot>
                      {org.isActive ? "Active" : "Inactive"}
                    </Badge>
                  </span>
                  <span className="text-sm text-slate-muted">{formatRelative(org.createdAt)}</span>
                  <div className="flex justify-end gap-1">
                    <Link
                      href={`/admin/organizations/${org.id}`}
                      aria-label={`Manage ${org.name}`}
                      className="inline-flex size-8 items-center justify-center rounded-md text-slate-muted hover:bg-fog/70 hover:text-ink"
                    >
                      <SettingsGearIcon />
                    </Link>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Rename ${org.name}`}
                      onClick={() => setDialog({ mode: "rename", org })}
                    >
                      <PencilIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Open ${org.name} workspace`}
                      disabled={!org.isActive || busyId === org.id}
                      onClick={() => void openWorkspace(org)}
                    >
                      <ExternalLinkIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={org.isActive ? `Make ${org.name} inactive` : `Make ${org.name} active`}
                      disabled={busyId === org.id}
                      onClick={() => void toggleActive(org)}
                    >
                      {org.isActive ? <PauseIcon /> : <PlayIcon />}
                    </Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-xl border border-line bg-raised/40 p-4">
        <h2 className="font-display text-lg font-semibold">Platform activity</h2>
        <div className="mt-3">
          <PlatformAuditLog events={audit} tenants={tenants} />
        </div>
      </section>

      {dialog?.mode === "create" ? (
        <CreateDialog
          onClose={() => setDialog(null)}
          onCreated={async (org) => {
            setOrgs((current) => [org, ...current]);
            setDialog(null);
            setNotice(`${org.name} created`);
            await refreshSummary();
          }}
        />
      ) : null}
      {dialog?.mode === "rename" ? (
        <RenameDialog
          org={dialog.org}
          onClose={() => setDialog(null)}
          onSaved={(org) => {
            replace(org);
            setDialog(null);
            setNotice(`Renamed to ${org.name}`);
          }}
        />
      ) : null}
    </div>
  );
}

function CreateDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (org: Organization) => void | Promise<void>;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [name, setName] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [ownerName, setOwnerName] = useState("");
  const [ownerPassword, setOwnerPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim()) {
      setError("Enter a name.");
      return;
    }
    if (ownerEmail.trim() && ownerPassword.length < 8) {
      setError("An owner needs a password of at least 8 characters.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const org = await createOrganization(await getAccessToken(), {
        name,
        ownerEmail,
        ownerName,
        ownerPassword,
      });
      await onCreated(org);
    } catch (reason) {
      setError(formatApiError(reason, "Could not create the organization"));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog title="New organization" titleId="new-org-title" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <Label htmlFor="org-name">Name</Label>
          <Input id="org-name" value={name} autoFocus onChange={(e) => setName(e.target.value)} />
          <FieldHint>The web address is made from the name.</FieldHint>
        </div>
        <fieldset className="space-y-3 rounded-lg border border-line p-3">
          <legend className="px-1 text-xs text-slate-muted">Owner (optional; add one later in Members)</legend>
          <div>
            <Label htmlFor="org-owner-email">Owner email</Label>
            <Input
              id="org-owner-email"
              type="email"
              value={ownerEmail}
              onChange={(e) => setOwnerEmail(e.target.value)}
            />
          </div>
          {ownerEmail.trim() ? (
            <>
              <div>
                <Label htmlFor="org-owner-name">Owner name</Label>
                <Input id="org-owner-name" value={ownerName} onChange={(e) => setOwnerName(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="org-owner-password">Owner password</Label>
                <Input
                  id="org-owner-password"
                  type="password"
                  autoComplete="new-password"
                  value={ownerPassword}
                  onChange={(e) => setOwnerPassword(e.target.value)}
                />
              </div>
            </>
          ) : null}
        </fieldset>
        {error ? <FieldError message={error} /> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="accent" disabled={busy}>
            {busy ? "Creating…" : "Create"}
          </Button>
        </div>
      </form>
    </AdminFormDialog>
  );
}

function RenameDialog({
  org,
  onClose,
  onSaved,
}: {
  org: Organization;
  onClose: () => void;
  onSaved: (org: Organization) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [name, setName] = useState(org.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim()) {
      setError("Enter a name.");
      return;
    }
    setBusy(true);
    try {
      onSaved(await updateOrganization(await getAccessToken(), org.id, { name }));
    } catch (reason) {
      setError(formatApiError(reason, "Could not rename"));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog title={`Rename ${org.name}`} titleId="rename-org-title" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <Label htmlFor="org-rename">Name</Label>
          <Input id="org-rename" value={name} autoFocus onChange={(e) => setName(e.target.value)} />
          <FieldHint>The web address (/{org.slug}) stays the same.</FieldHint>
        </div>
        {error ? <FieldError message={error} /> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="accent" disabled={busy}>
            Save
          </Button>
        </div>
      </form>
    </AdminFormDialog>
  );
}
