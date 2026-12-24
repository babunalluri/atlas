/**
 * Organization tabs about people and what they use: Members (with bulk upload),
 * Wings & Teams (with import from another organization) and LLMs (with import).
 */
import { useEffect, useMemo, useState } from "react";

import { AdminFormDialog } from "@/components/ui/AdminFormDialog";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import { DownloadIcon, PauseIcon, PlayIcon, PlusIcon, TrashIcon, UploadIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  createTenantUser,
  deleteTenantUser,
  listTeams,
  listTenantUsers,
  listWorkflows,
  updateTenantUser,
} from "@/lib/api/admin";
import {
  BULK_MAX_ROWS,
  BULK_TEMPLATE,
  bulkAddPeople,
  importLlms,
  importResources,
  listCatalog,
  listOrgLlms,
  orgToken,
  parseBulkCsv,
  type BulkResult,
  type CatalogItem,
  type OrgLlm,
  type Organization,
} from "@/lib/api/organizations";
import { ROLE_OPTIONS, type AssignableRole, type TenantUser } from "@/lib/api/types";
import { listWings, type WingSummary } from "@/lib/api/wings";
import { useAgentOsToken } from "@/lib/auth/token";

const roleLabel = (role: string) => ROLE_OPTIONS.find((item) => item.value === role)?.label ?? role;

function Notice({ text }: { text: string | null }) {
  return text ? (
    <p role="status" className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm">
      {text}
    </p>
  ) : null;
}

/** A token that acts inside this organization. */
function useOrgToken(orgId: string) {
  const { getAccessToken } = useAgentOsToken();
  return async () => orgToken(await getAccessToken(), orgId);
}

const IMPORT_KINDS: Record<string, string> = {
  agents: "agent",
  teams: "team",
  workflows: "flow",
  wings: "wing",
  tools: "tool",
  knowledge_bases: "knowledge base",
};

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

// ---- Members --------------------------------------------------------------------------------

export function MembersTab({ org }: { org: Organization }) {
  const token = useOrgToken(org.id);
  const [people, setPeople] = useState<TenantUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"add" | "bulk" | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [q, setQ] = useState("");

  async function reload() {
    try {
      setPeople(await listTenantUsers(await token()));
    } catch (reason) {
      setError(formatApiError(reason, "Could not load the members"));
    }
  }

  useEffect(() => {
    setPeople(null);
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [org.id]);

  const needle = q.trim().toLowerCase();
  const rows = useMemo(
    () =>
      (people ?? []).filter(
        (person) =>
          !needle ||
          person.displayName.toLowerCase().includes(needle) ||
          (person.email ?? "").toLowerCase().includes(needle),
      ),
    [people, needle],
  );

  async function toggle(person: TenantUser) {
    setBusyId(person.id);
    setError(null);
    try {
      const updated = await updateTenantUser(await token(), person.id, { isActive: !person.isActive });
      setPeople((current) => (current ?? []).map((row) => (row.id === updated.id ? updated : row)));
      setNotice(`${updated.displayName} ${updated.isActive ? "enabled" : "disabled"}`);
    } catch (reason) {
      setError(formatApiError(reason, "Could not change that person"));
    } finally {
      setBusyId(null);
    }
  }

  async function remove(person: TenantUser) {
    if (!window.confirm(`Remove ${person.displayName} from ${org.name}?`)) return;
    setBusyId(person.id);
    setError(null);
    try {
      await deleteTenantUser(await token(), person.id);
      setPeople((current) => (current ?? []).filter((row) => row.id !== person.id));
      setNotice(`${person.displayName} removed`);
    } catch (reason) {
      setError(formatApiError(reason, "Could not remove that person"));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="w-full max-w-sm">
          <Input
            value={q}
            aria-label="Search members"
            placeholder="Search members…"
            onChange={(event) => setQ(event.target.value)}
          />
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" size="sm" icon={<UploadIcon />} onClick={() => setDialog("bulk")}>
            Bulk upload
          </Button>
          <Button variant="accent" size="sm" icon={<PlusIcon />} onClick={() => setDialog("add")}>
            Add user
          </Button>
        </div>
      </div>
      <Notice text={notice} />
      {error ? <FieldError message={error} /> : null}
      <section className="table-shell rounded-xl">
        {people === null ? (
          <p className="px-4 py-6 text-sm text-slate-muted">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-slate-muted">
            {people.length ? "Nobody matches." : "No members yet."}
          </p>
        ) : (
          <ul aria-label="Members">
            {rows.map((person) => (
              <li key={person.id} className="border-b border-line/60 last:border-0">
                <div className="grid items-center gap-3 px-4 py-2.5 md:grid-cols-[1.6fr_0.8fr_0.7fr_auto]">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{person.displayName}</p>
                    <p className="truncate text-xs text-slate-muted">{person.email}</p>
                  </div>
                  <span className="text-sm">{roleLabel(person.role)}</span>
                  <span>
                    <Badge
                      tone={person.status === "active" ? "success" : person.status === "pending" ? "warning" : "neutral"}
                      dot
                    >
                      {person.status}
                    </Badge>
                  </span>
                  <div className="flex justify-end gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={person.isActive ? `Disable ${person.displayName}` : `Enable ${person.displayName}`}
                      disabled={busyId === person.id}
                      onClick={() => void toggle(person)}
                    >
                      {person.isActive ? <PauseIcon /> : <PlayIcon />}
                    </Button>
                    <Button
                      variant="danger"
                      size="icon"
                      aria-label={`Remove ${person.displayName}`}
                      disabled={busyId === person.id}
                      onClick={() => void remove(person)}
                    >
                      <TrashIcon />
                    </Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      {dialog === "add" ? (
        <AddPersonDialog
          org={org}
          onClose={() => setDialog(null)}
          onAdded={(person) => {
            setPeople((current) => [...(current ?? []), person]);
            setDialog(null);
            setNotice(
              person.signInUrl
                ? `${person.displayName} added. Invitation link: ${person.signInUrl}`
                : `${person.displayName} added`,
            );
          }}
        />
      ) : null}
      {dialog === "bulk" ? (
        <BulkDialog
          org={org}
          onClose={() => {
            setDialog(null);
            void reload();
          }}
        />
      ) : null}
    </div>
  );
}

function AddPersonDialog({
  org,
  onClose,
  onAdded,
}: {
  org: Organization;
  onClose: () => void;
  onAdded: (person: TenantUser) => void;
}) {
  const token = useOrgToken(org.id);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<AssignableRole>("end_user");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!email.includes("@")) {
      setError("Enter an email.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onAdded(
        await createTenantUser(await token(), {
          email: email.trim(),
          displayName: name.trim() || email.split("@")[0],
          role,
          isActive: true,
          timezone: "UTC",
          workflowIds: [],
          teamIds: [],
        }),
      );
    } catch (reason) {
      setError(formatApiError(reason, "Could not add that person"));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog title={`Add someone to ${org.name}`} titleId="add-member-title" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <Label htmlFor="member-email">Email</Label>
          <Input id="member-email" type="email" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="member-name">Name</Label>
          <Input id="member-name" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="member-role">Role</Label>
          <div className="w-44">
            <Select id="member-role" value={role} onChange={(e) => setRole(e.target.value as AssignableRole)}>
              {ROLE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </div>
          <FieldHint>They get an invitation to set their own password.</FieldHint>
        </div>
        {error ? <FieldError message={error} /> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="accent" disabled={busy}>
            Add
          </Button>
        </div>
      </form>
    </AdminFormDialog>
  );
}

function BulkDialog({ org, onClose }: { org: Organization; onClose: () => void }) {
  const token = useOrgToken(org.id);
  const [text, setText] = useState("");
  const [results, setResults] = useState<BulkResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function readFile(file: File | undefined) {
    if (!file) return;
    if (file.size > 512 * 1024) {
      setError("That file is too large.");
      return;
    }
    setText(await file.text());
  }

  async function upload() {
    const parsed = parseBulkCsv(text);
    if (parsed.problem) {
      setError(parsed.problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const done = await bulkAddPeople(await token(), parsed.rows);
      setResults(done.results);
    } catch (reason) {
      setError(formatApiError(reason, "Upload failed"));
    } finally {
      setBusy(false);
    }
  }

  const template = `data:text/csv;charset=utf-8,${encodeURIComponent(BULK_TEMPLATE)}`;
  return (
    <AdminFormDialog title={`Bulk upload to ${org.name}`} titleId="bulk-title" onClose={onClose}>
      {results ? (
        <div className="space-y-3">
          <p className="text-sm">
            {results.filter((r) => r.ok).length} added, {results.filter((r) => !r.ok).length} not added.
          </p>
          <ul className="max-h-80 overflow-y-auto text-sm" aria-label="Upload results">
            {results.map((item) => (
              <li key={item.row} className="flex justify-between gap-3 border-b border-line/60 py-1.5">
                <span className="truncate">
                  {item.row}. {item.email || "(no email)"}
                </span>
                <span className={item.ok ? "text-teal" : "text-rose"}>{item.detail}</span>
              </li>
            ))}
          </ul>
          <div className="flex justify-end">
            <Button variant="accent" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-slate-muted">
            Up to {BULK_MAX_ROWS} people. Columns: username, email, department, designation,
            permissions (admin, builder, user, support_l1, support_l2), wings (names separated
            by &quot;;&quot;) and send_email. Each row stands alone.
          </p>
          <a href={template} download="atlas-people.csv" className="inline-flex items-center gap-1 text-sm text-teal hover:underline">
            <DownloadIcon /> Template
          </a>
          <div>
            <Label htmlFor="bulk-file">CSV file</Label>
            <input
              id="bulk-file"
              type="file"
              accept=".csv,text/csv"
              className="block text-sm"
              onChange={(e) => void readFile(e.target.files?.[0])}
            />
          </div>
          <div>
            <Label htmlFor="bulk-text">…or paste it</Label>
            <Textarea id="bulk-text" className="mono-cell min-h-40 text-xs" value={text} onChange={(e) => setText(e.target.value)} />
          </div>
          {error ? <FieldError message={error} /> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="accent" disabled={busy || !text.trim()} onClick={() => void upload()}>
              {busy ? "Uploading…" : "Upload"}
            </Button>
          </div>
        </div>
      )}
    </AdminFormDialog>
  );
}

// ---- Import from another organization -------------------------------------------------------

function SourcePicker({
  orgs,
  current,
  value,
  onChange,
}: {
  orgs: Organization[];
  current: Organization;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="w-72">
      <Select id="import-source" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Pick an organization…</option>
        {orgs
          .filter((org) => org.id !== current.id && org.isActive)
          .map((org) => (
            <option key={org.id} value={org.id}>
              {org.name}
            </option>
          ))}
      </Select>
    </div>
  );
}

export function WingsTab({ org, orgs }: { org: Organization; orgs: Organization[] }) {
  const { getAccessToken } = useAgentOsToken();
  const token = useOrgToken(org.id);
  const [wings, setWings] = useState<WingSummary[] | null>(null);
  const [teams, setTeams] = useState(0);
  const [flows, setFlows] = useState(0);
  const [source, setSource] = useState("");
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function reload() {
    try {
      const scoped = await token();
      const [list, teamRows, flowRows] = await Promise.all([
        listWings(scoped),
        listTeams(scoped),
        listWorkflows(scoped),
      ]);
      setWings(list.items);
      setTeams(teamRows.length);
      setFlows(flowRows.length);
    } catch (reason) {
      setError(formatApiError(reason, "Could not load wings"));
    }
  }

  useEffect(() => {
    setWings(null);
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [org.id]);

  useEffect(() => {
    setCatalog([]);
    setPicked([]);
    if (!source) return;
    let cancelled = false;
    void (async () => {
      try {
        const items = await listCatalog(await getAccessToken(), source);
        if (!cancelled) setCatalog(items);
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not load that organization"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, getAccessToken]);

  async function runImport() {
    setBusy(true);
    setError(null);
    try {
      const done = await importResources(await getAccessToken(), {
        sourceId: source,
        destinationId: org.id,
        items: catalog.filter((item) => picked.includes(item.id)),
      });
      const counts = Object.entries(done.counts)
        .filter(([, count]) => count > 0)
        .map(([kind, count]) => plural(count, IMPORT_KINDS[kind] ?? kind.replace(/_/g, " ").replace(/s$/, "")))
        .join(", ");
      setNotice(
        `Imported ${counts || "nothing"} as drafts.${done.warnings.length ? ` ${done.warnings.join(" ")}` : ""}`,
      );
      setPicked([]);
      await reload();
    } catch (reason) {
      setError(formatApiError(reason, "Import failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-line bg-raised/40 p-4">
        <p className="text-sm text-slate-muted">
          {wings === null
            ? "Loading…"
            : `${plural(wings.length, "wing")}, ${plural(teams, "team")} and ${plural(flows, "flow")} in ${org.name}.`}
        </p>
        {wings?.length ? (
          <ul className="mt-3 flex flex-wrap gap-2" aria-label="Wings">
            {wings.map((wing) => (
              <li key={wing.id}>
                <Badge tone={wing.status === "active" ? "success" : "neutral"} uppercase={false}>
                  {wing.name}
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
      <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
        <h3 className="font-display text-lg font-semibold">Import from another organization</h3>
        <p className="text-sm text-slate-muted">
          Copies arrive as drafts, with the agents, tools and knowledge they need. Credentials,
          model keys and documents stay behind, and nobody is given access yet.
        </p>
        <Label htmlFor="import-source">From</Label>
        <SourcePicker orgs={orgs} current={org} value={source} onChange={setSource} />
        {source ? (
          catalog.length === 0 ? (
            <p className="text-sm text-slate-muted">Nothing to import there.</p>
          ) : (
            <ul className="max-h-72 space-y-1 overflow-y-auto" aria-label="Importable items">
              {catalog.map((item) => (
                <li key={item.id}>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={picked.includes(item.id)}
                      onChange={(e) =>
                        setPicked((current) =>
                          e.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id),
                        )
                      }
                    />
                    <Badge tone="info">{item.kind === "workflow" ? "flow" : item.kind}</Badge>
                    {item.name}
                    <span className="text-xs text-slate-muted">{item.status}</span>
                  </label>
                </li>
              ))}
            </ul>
          )
        ) : null}
        <Notice text={notice} />
        {error ? <FieldError message={error} /> : null}
        <Button variant="accent" size="sm" disabled={busy || picked.length === 0} onClick={() => void runImport()}>
          {busy ? "Importing…" : `Import ${picked.length || ""}`.trim()}
        </Button>
      </section>
    </div>
  );
}

export function LlmsTab({ org, orgs }: { org: Organization; orgs: Organization[] }) {
  const { getAccessToken } = useAgentOsToken();
  const [models, setModels] = useState<OrgLlm[] | null>(null);
  const [source, setSource] = useState("");
  const [sourceModels, setSourceModels] = useState<OrgLlm[]>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setModels(null);
    void (async () => {
      try {
        const rows = await listOrgLlms(await getAccessToken(), org.id);
        if (!cancelled) setModels(rows);
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not load models"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [org.id, getAccessToken]);

  useEffect(() => {
    setSourceModels([]);
    setPicked([]);
    if (!source) return;
    let cancelled = false;
    void (async () => {
      try {
        const rows = await listOrgLlms(await getAccessToken(), source);
        if (!cancelled) setSourceModels(rows);
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not load that organization"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, getAccessToken]);

  async function runImport() {
    setBusy(true);
    setError(null);
    try {
      const done = await importLlms(await getAccessToken(), org.id, source, picked);
      setModels((current) => [...(current ?? []), ...done.imported]);
      setNotice(
        `Imported ${done.imported.length} model${done.imported.length === 1 ? "" : "s"}.${done.warnings.length ? ` ${done.warnings.join(" ")}` : ""}`,
      );
      setPicked([]);
    } catch (reason) {
      setError(formatApiError(reason, "Import failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <section className="table-shell rounded-xl">
        {models === null ? (
          <p className="px-4 py-6 text-sm text-slate-muted">Loading…</p>
        ) : models.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-slate-muted">No models yet.</p>
        ) : (
          <ul aria-label="Models">
            {models.map((model) => (
              <li key={model.id} className="flex items-center justify-between gap-3 border-b border-line/60 px-4 py-2.5 last:border-0">
                <div className="min-w-0">
                  <p className="font-medium">{model.nickname}</p>
                  <p className="mono-cell text-xs text-slate-muted">
                    {model.provider} · {model.modelName}
                  </p>
                </div>
                <div className="flex gap-1">
                  {model.isDefault ? <Badge tone="info">Default</Badge> : null}
                  <Badge tone={model.hasKey ? "success" : "warning"}>{model.hasKey ? "Key set" : "No key"}</Badge>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
        <h3 className="font-display text-lg font-semibold">Import from another organization</h3>
        <p className="text-sm text-slate-muted">
          The model settings are copied; API keys never leave their organization.
        </p>
        <Label htmlFor="import-source">From</Label>
        <SourcePicker orgs={orgs} current={org} value={source} onChange={setSource} />
        {source ? (
          <ul className="space-y-1" aria-label="Importable models">
            {sourceModels.map((model) => (
              <li key={model.id}>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={picked.includes(model.id)}
                    onChange={(e) =>
                      setPicked((current) =>
                        e.target.checked ? [...current, model.id] : current.filter((id) => id !== model.id),
                      )
                    }
                  />
                  {model.nickname}
                  <span className="mono-cell text-xs text-slate-muted">
                    {model.provider} · {model.modelName}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        ) : null}
        <Notice text={notice} />
        {error ? <FieldError message={error} /> : null}
        <Button variant="accent" size="sm" disabled={busy || picked.length === 0} onClick={() => void runImport()}>
          {busy ? "Importing…" : "Import"}
        </Button>
      </section>
    </div>
  );
}
