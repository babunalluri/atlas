import { Link } from "@/i18n/navigation";
import { useEffect, useRef, useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button, buttonClassName } from "@/components/ui/Button";
import { Input } from "@/components/ui/Field";
import { PencilIcon, PlusIcon, TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  deleteStorage,
  formatBytes,
  listStorages,
  plural,
  usedPercent,
  type Storage,
} from "@/lib/api/storages";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

const ROW = "md:grid-cols-[minmax(0,1.6fr)_0.6fr_0.7fr_minmax(0,1.2fr)_0.7fr_auto]";

export function UsageBar({ storage }: { storage: Pick<Storage, "used_bytes" | "quota_mb"> }) {
  const percent = usedPercent(storage);
  const tone = percent >= 90 ? "bg-rose" : percent >= 75 ? "bg-amber" : "bg-teal";
  return (
    <div className="min-w-0">
      <div
        className="h-1.5 overflow-hidden rounded-full bg-fog"
        role="meter"
        aria-label="Space used"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div className={`h-full ${tone}`} style={{ width: `${Math.max(percent, 1)}%` }} />
      </div>
      <p className="mt-1 text-xs text-slate-muted">
        {formatBytes(storage.used_bytes)} of {storage.quota_mb.toLocaleString()} MB
      </p>
    </div>
  );
}

export function StorageList({ initial }: { initial: Storage[] }) {
  const { getAccessToken } = useAgentOsToken();
  const [items, setItems] = useState(initial);
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        setItems(await listStorages(await getAccessToken(), q));
      } catch (reason) {
        setError(formatApiError(reason, "Couldn't load storages"));
      } finally {
        setLoading(false);
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [q, getAccessToken]);

  async function remove(row: Storage) {
    if (
      !window.confirm(
        `Delete ${row.display_name}? This deletes all its tables and data (${plural(row.record_count, "record")}). Agents and tools using "${row.name}" lose it.`,
      )
    ) {
      return;
    }
    try {
      await deleteStorage(await getAccessToken(), row.id);
      setItems((current) => current.filter((item) => item.id !== row.id));
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't delete the storage"));
    }
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Storages</h1>
          <p className="mt-0.5 max-w-2xl text-sm text-slate-muted">
            Databases of tables and records for this workspace. Agents and teams with storage on
            use them by name, Python tools use them as <code className="font-mono">self.storage</code>,
            and you can browse and query them here.
          </p>
        </div>
        <Link href="/admin/storages/new" className={buttonClassName({ variant: "accent" })}>
          <PlusIcon />
          Create storage
        </Link>
      </header>

      {error ? (
        <p className="rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose" role="alert">
          {error}
        </p>
      ) : null}

      <section className="table-shell rounded-xl">
        <div className="grid gap-2 border-b border-line px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
          <Input
            value={q}
            aria-label="Search storages"
            placeholder="Search by name or description…"
            onChange={(event) => setQ(event.target.value)}
          />
          <p className="text-xs text-slate-muted">
            {loading ? "Loading…" : plural(items.length, "storage")}
          </p>
        </div>
        <div className={`hidden gap-3 border-b border-line px-4 py-2 md:grid ${ROW}`}>
          <span className="th-label">Storage</span>
          <span className="th-label">Tables</span>
          <span className="th-label">Records</span>
          <span className="th-label">Space</span>
          <span className="th-label">Updated</span>
          <span className="th-label w-16 text-right">Actions</span>
        </div>
        <ul>
          {items.map((row) => (
            <li
              key={row.id}
              className={`grid items-center gap-3 border-b border-line/60 px-4 py-2.5 transition last:border-0 hover:bg-mist/70 ${ROW}`}
            >
              <Link href={`/admin/storages/${row.id}`} className="min-w-0">
                <p className="flex items-center gap-1.5 truncate text-sm font-medium">
                  {row.display_name}
                  {row.active ? null : <Badge tone="warning">Off</Badge>}
                  {row.schema_mode === "schemafull" ? <Badge tone="info">Schemafull</Badge> : null}
                </p>
                <p className="truncate font-mono text-xs text-slate-muted">{row.name}</p>
              </Link>
              <p className="text-sm tabular-nums">{row.table_count.toLocaleString()}</p>
              <p className="text-sm tabular-nums">{row.record_count.toLocaleString()}</p>
              <UsageBar storage={row} />
              <p className="mono-cell text-slate-muted">{formatRelative(row.updated_at)}</p>
              <div className="flex w-16 justify-end gap-0.5">
                <Link
                  href={`/admin/storages/${row.id}`}
                  className={buttonClassName({ variant: "ghost", size: "icon" })}
                  aria-label={`Open ${row.display_name}`}
                  title="Open"
                >
                  <PencilIcon />
                </Link>
                <Button
                  size="icon"
                  variant="danger"
                  aria-label={`Delete ${row.display_name}`}
                  title="Delete"
                  onClick={() => void remove(row)}
                >
                  <TrashIcon />
                </Button>
              </div>
            </li>
          ))}
          {items.length === 0 && !loading ? (
            <li className="px-4 py-10 text-center text-sm text-slate-muted">
              {q.trim()
                ? "No storages match."
                : "No storages yet. Create one to give agents and tools a place to keep records."}
            </li>
          ) : null}
        </ul>
      </section>
    </div>
  );
}
