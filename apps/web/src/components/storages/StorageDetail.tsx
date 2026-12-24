import { Link, useRouter } from "@/i18n/navigation";
import { useState } from "react";

import { QueryPanel } from "@/components/storages/QueryPanel";
import { UsageBar } from "@/components/storages/StorageList";
import { BackLink } from "@/components/ui/BackLink";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { EditorActions } from "@/components/ui/EditorActions";
import { FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import { PlusIcon, SaveIcon, TrashIcon } from "@/components/ui/icons";
import { Switch } from "@/components/ui/Switch";
import { formatApiError } from "@/lib/agentos/client";
import {
  MAX_QUOTA_MB,
  createTable,
  deleteStorage,
  deleteTable,
  formatBytes,
  getStorage,
  plural,
  quotaProblem,
  tableNameProblem,
  updateStorage,
  type SchemaMode,
  type StorageDetail as Detail,
  type StorageTable,
} from "@/lib/api/storages";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

type Tab = "tables" | "query" | "settings";
const TABS: Array<{ key: Tab; label: string }> = [
  { key: "tables", label: "Tables" },
  { key: "query", label: "Query" },
  { key: "settings", label: "Settings" },
];

export function Tabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
}: {
  label: string;
  tabs: Array<{ key: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div role="tablist" aria-label={label} className="flex gap-1 border-b border-line">
      {tabs.map((item) => (
        <button
          key={item.key}
          type="button"
          role="tab"
          aria-selected={value === item.key}
          onClick={() => onChange(item.key)}
          className={cn(
            "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition",
            value === item.key ? "border-teal text-ink" : "border-transparent text-slate-muted hover:text-ink",
          )}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

export function Notice({ error, notice }: { error: string | null; notice?: string | null }) {
  if (error) {
    return (
      <p className="rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose" role="alert">
        {error}
      </p>
    );
  }
  if (notice) {
    return (
      <p className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm" role="status">
        {notice}
      </p>
    );
  }
  return null;
}

export function StorageDetail({ initial }: { initial: Detail }) {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [row, setRow] = useState(initial);
  const [tab, setTab] = useState<Tab>("tables");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function refresh() {
    try {
      setRow(await getStorage(await getAccessToken(), row.id));
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't reload the storage"));
    }
  }

  async function remove() {
    if (
      !window.confirm(
        `Delete ${row.display_name}? This will delete all tables and data within it (${plural(row.record_count, "record")}).`,
      )
    ) {
      return;
    }
    try {
      await deleteStorage(await getAccessToken(), row.id);
      router.push("/admin/storages");
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't delete the storage"));
    }
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="text-xs text-slate-muted">
            <Link href="/admin/storages" className="hover:text-ink">
              Storages
            </Link>
            <span className="mx-1.5">/</span>
            {row.name}
          </p>
          <div className="flex min-w-0 items-center gap-1.5">
            <BackLink href="/admin/storages" label="Back to storages" />
            <h1 className="min-w-0 truncate font-display text-2xl font-semibold tracking-tight">
              {row.display_name}
            </h1>
            {row.active ? <Badge tone="success">Active</Badge> : <Badge tone="warning">Off</Badge>}
          </div>
          <p className="text-sm text-slate-muted">
            Agents and tools use it as <code className="font-mono text-ink">{row.name}</code>
            {row.description ? ` · ${row.description}` : ""}
          </p>
        </div>
        <EditorActions>
          <Button variant="danger" size="sm" icon={<TrashIcon />} onClick={() => void remove()}>
            Delete
          </Button>
        </EditorActions>
      </header>

      <div className="grid gap-3 sm:grid-cols-4">
        <Fact label="Tables" value={row.table_count.toLocaleString()} />
        <Fact label="Records" value={row.record_count.toLocaleString()} />
        <div className="rounded-xl border border-line bg-raised/40 px-4 py-3 sm:col-span-2">
          <p className="th-label mb-1.5">Space</p>
          <UsageBar storage={row} />
        </div>
      </div>

      {!row.active ? (
        <p className="rounded-md border border-amber/30 bg-amber/10 px-3 py-1.5 text-sm">
          This storage is off: agents and Python tools can't see it. You can still browse and query it here.
        </p>
      ) : null}
      <Notice error={error} notice={notice} />

      <Tabs label="Storage" tabs={TABS} value={tab} onChange={setTab} />
      <div role="tabpanel">
        {tab === "tables" ? (
          <TablesTab row={row} onChanged={refresh} onError={setError} />
        ) : tab === "query" ? (
          <QueryPanel storageId={row.id} onChanged={() => void refresh()} />
        ) : (
          <SettingsTab
            row={row}
            onSaved={(next) => {
              setRow(next);
              setNotice("Saved");
              setError(null);
            }}
            onError={setError}
          />
        )}
      </div>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-line bg-raised/40 px-4 py-3">
      <p className="th-label">{label}</p>
      <p className="mt-1 font-display text-2xl font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function TablesTab({
  row,
  onChanged,
  onError,
}: {
  row: Detail;
  onChanged: () => Promise<void>;
  onError: (message: string | null) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [name, setName] = useState("");
  const [mode, setMode] = useState<SchemaMode>(row.schema_mode);
  const [busy, setBusy] = useState(false);

  async function add(event: React.FormEvent) {
    event.preventDefault();
    const issue = tableNameProblem(name.trim());
    if (issue) {
      onError(issue);
      return;
    }
    setBusy(true);
    onError(null);
    try {
      await createTable(await getAccessToken(), row.id, { name: name.trim(), schema_mode: mode });
      setName("");
      await onChanged();
    } catch (reason) {
      onError(formatApiError(reason, "Couldn't create the table"));
    } finally {
      setBusy(false);
    }
  }

  async function remove(table: StorageTable) {
    if (!window.confirm(`Delete table ${table.name} and its ${plural(table.record_count, "record")}?`)) return;
    try {
      await deleteTable(await getAccessToken(), row.id, table.name);
      await onChanged();
    } catch (reason) {
      onError(formatApiError(reason, "Couldn't delete the table"));
    }
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <section className="table-shell rounded-xl">
        <ul aria-label="Tables">
          {row.tables.map((table) => (
            <li
              key={table.id}
              className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 border-b border-line/60 px-4 py-2.5 last:border-0 hover:bg-mist/70"
            >
              <Link href={`/admin/storages/${row.id}/tables/${encodeURIComponent(table.name)}`} className="min-w-0">
                <p className="flex items-center gap-1.5 truncate font-mono text-sm font-medium">
                  {table.name}
                  <Badge tone={table.schema_mode === "schemafull" ? "info" : "neutral"}>{table.schema_mode}</Badge>
                </p>
                <p className="text-xs text-slate-muted">
                  {plural(table.record_count, "record")} · {formatBytes(table.used_bytes)} ·{" "}
                  {plural(table.fields.length, "field")} · updated {formatRelative(table.updated_at)}
                </p>
              </Link>
              <Link
                href={`/admin/storages/${row.id}/tables/${encodeURIComponent(table.name)}`}
                className="text-sm text-teal hover:underline"
              >
                Open
              </Link>
              <Button
                size="icon"
                variant="danger"
                aria-label={`Delete table ${table.name}`}
                title="Delete table"
                onClick={() => void remove(table)}
              >
                <TrashIcon />
              </Button>
            </li>
          ))}
          {row.tables.length === 0 ? (
            <li className="px-4 py-8 text-center text-sm text-slate-muted">
              {row.schema_mode === "schemaless"
                ? "No tables yet. Create one, or write a record and its table appears."
                : "No tables yet. This storage is schemafull: create a table and define its fields."}
            </li>
          ) : null}
        </ul>
      </section>
      <div className="space-y-4">
        <form className="space-y-3 rounded-xl border border-line bg-raised/40 p-4" onSubmit={(event) => void add(event)}>
          <h2 className="text-sm font-semibold">New table</h2>
          <div>
            <Label htmlFor="st-table-name">Name</Label>
            <Input
              id="st-table-name"
              className="font-mono"
              value={name}
              maxLength={63}
              placeholder="leads"
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="st-table-mode">Schema</Label>
            <Select id="st-table-mode" value={mode} onChange={(event) => setMode(event.target.value as SchemaMode)}>
              <option value="schemaless">Schemaless</option>
              <option value="schemafull">Schemafull</option>
            </Select>
          </div>
          <Button type="submit" variant="secondary" icon={<PlusIcon />} disabled={busy}>
            Create table
          </Button>
        </form>
        <section className="rounded-xl border border-line bg-raised/40 p-4">
          <h2 className="text-sm font-semibold">Used by</h2>
          {row.used_by.length ? (
            <ul className="mt-2 space-y-1 text-sm" aria-label="Used by">
              {row.used_by.map((item) => (
                <li key={item.id} className="flex items-center justify-between gap-2">
                  <Link
                    href={item.kind === "agent" ? `/admin/agents/${item.id}` : `/admin/teams/${item.id}`}
                    className="truncate hover:underline"
                  >
                    {item.name}
                  </Link>
                  <span className="flex gap-1">
                    <Badge tone="neutral">{item.kind}</Badge>
                    <Badge tone={item.write ? "warning" : "neutral"}>{item.write ? "writes" : "reads"}</Badge>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-xs text-slate-muted">
              No agent or team picks this storage by name. Those set to use all storages, and Python tools
              with storage access, can still use it.
            </p>
          )}
        </section>
      </div>
    </div>
  );
}

function SettingsTab({
  row,
  onSaved,
  onError,
}: {
  row: Detail;
  onSaved: (row: Detail) => void;
  onError: (message: string | null) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [displayName, setDisplayName] = useState(row.display_name);
  const [description, setDescription] = useState(row.description);
  const [mode, setMode] = useState<SchemaMode>(row.schema_mode);
  const [quota, setQuota] = useState(String(row.quota_mb));
  const [active, setActive] = useState(row.active);
  const [busy, setBusy] = useState(false);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const quotaMb = Number(quota);
    const issue = !displayName.trim() ? "Give the storage a display name" : quotaProblem(quotaMb);
    if (issue) {
      onError(issue);
      return;
    }
    setBusy(true);
    try {
      onSaved(
        await updateStorage(await getAccessToken(), row.id, {
          display_name: displayName.trim(),
          description: description.trim(),
          schema_mode: mode,
          quota_mb: quotaMb,
          active,
        }),
      );
    } catch (reason) {
      onError(formatApiError(reason, "Couldn't save the storage"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="max-w-3xl space-y-4" onSubmit={(event) => void save(event)}>
      <section className="grid gap-3 rounded-xl border border-line bg-raised/40 p-4 sm:grid-cols-2">
        <div>
          <Label htmlFor="st-edit-display">Display name</Label>
          <Input
            id="st-edit-display"
            value={displayName}
            maxLength={120}
            onChange={(event) => setDisplayName(event.target.value)}
          />
        </div>
        <div>
          <Label>Name</Label>
          <p className="py-2 font-mono text-sm">{row.name}</p>
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="st-edit-description">Description</Label>
          <Textarea
            id="st-edit-description"
            rows={3}
            maxLength={2000}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="st-edit-mode">Schema type for new tables</Label>
          <Select id="st-edit-mode" value={mode} onChange={(event) => setMode(event.target.value as SchemaMode)}>
            <option value="schemaless">Schemaless</option>
            <option value="schemafull">Schemafull</option>
          </Select>
          <FieldHint>Existing tables keep their own setting.</FieldHint>
        </div>
        <div>
          <Label htmlFor="st-edit-quota" hint={`Using ${formatBytes(row.used_bytes)}`}>
            Quota (MB)
          </Label>
          <Input
            id="st-edit-quota"
            type="number"
            min={1}
            max={MAX_QUOTA_MB}
            value={quota}
            onChange={(event) => setQuota(event.target.value)}
          />
        </div>
        <div className="flex items-center gap-3 sm:col-span-2">
          <Switch checked={active} onChange={setActive} label="Active" />
          <span className="text-sm">
            Active <span className="text-slate-muted">· when off, agents and Python tools can't see it</span>
          </span>
        </div>
      </section>
      <div className="flex justify-end">
        <Button type="submit" variant="accent" icon={<SaveIcon />} disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  );
}
