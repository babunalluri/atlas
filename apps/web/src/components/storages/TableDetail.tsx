import { Link, useRouter } from "@/i18n/navigation";
import { useCallback, useEffect, useState } from "react";

import { QueryPanel } from "@/components/storages/QueryPanel";
import { Notice, Tabs } from "@/components/storages/StorageDetail";
import { BackLink } from "@/components/ui/BackLink";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { EditorActions } from "@/components/ui/EditorActions";
import { FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import { PencilIcon, PlusIcon, SaveIcon, TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  FIELD_TYPES,
  createRecord,
  defineField,
  defineIndex,
  deleteRecord,
  deleteTable,
  fieldNameProblem,
  fieldType,
  formatBytes,
  listRecords,
  parseDefault,
  parseRecord,
  plural,
  removeField,
  removeIndex,
  updateRecord,
  updateTable,
  type SchemaMode,
  type StorageDetail,
  type StorageRecord,
  type StorageTable,
} from "@/lib/api/storages";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

type Tab = "schema" | "data" | "query";
const TABS: Array<{ key: Tab; label: string }> = [
  { key: "schema", label: "Schema" },
  { key: "data", label: "Data" },
  { key: "query", label: "Query" },
];
const PAGE = 25;

export function TableDetail({ storage, initial }: { storage: StorageDetail; initial: StorageTable }) {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [table, setTable] = useState(initial);
  const [tab, setTab] = useState<Tab>("data");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const base = `/admin/storages/${storage.id}`;

  async function remove() {
    if (!window.confirm(`Delete table ${table.name} and its ${plural(table.record_count, "record")}?`)) return;
    try {
      await deleteTable(await getAccessToken(), storage.id, table.name);
      router.push(base);
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't delete the table"));
    }
  }

  function changed(next: StorageTable, message?: string) {
    setTable(next);
    setError(null);
    setNotice(message ?? null);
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
            <Link href={base} className="hover:text-ink">
              {storage.name}
            </Link>
            <span className="mx-1.5">/</span>
            {table.name}
          </p>
          <div className="flex items-center gap-1.5">
            <BackLink href={base} label={`Back to ${storage.display_name}`} />
            <h1 className="font-mono text-2xl font-semibold tracking-tight">{table.name}</h1>
            <Badge tone={table.schema_mode === "schemafull" ? "info" : "neutral"}>{table.schema_mode}</Badge>
          </div>
          <p className="text-sm text-slate-muted">
            {plural(table.record_count, "record")} · {formatBytes(table.used_bytes)} · records are{" "}
            <code className="font-mono">{table.name}:id</code>
          </p>
        </div>
        <EditorActions>
          <Button variant="danger" size="sm" icon={<TrashIcon />} onClick={() => void remove()}>
            Delete table
          </Button>
        </EditorActions>
      </header>
      <Notice error={error} notice={notice} />
      <Tabs label="Table" tabs={TABS} value={tab} onChange={setTab} />
      <div role="tabpanel">
        {tab === "schema" ? (
          <SchemaTab storageId={storage.id} table={table} onChanged={changed} onError={setError} />
        ) : tab === "data" ? (
          <DataTab
            storageId={storage.id}
            table={table}
            onError={setError}
            onCount={(count) => setTable((current) => ({ ...current, record_count: count }))}
          />
        ) : (
          <QueryPanel storageId={storage.id} initialQuery={`SELECT * FROM ${table.name} LIMIT 20`} />
        )}
      </div>
    </div>
  );
}

function SchemaTab({
  storageId,
  table,
  onChanged,
  onError,
}: {
  storageId: string;
  table: StorageTable;
  onChanged: (table: StorageTable, message?: string) => void;
  onError: (message: string | null) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [mode, setMode] = useState<SchemaMode>(table.schema_mode);
  const [fieldName, setFieldName] = useState("");
  const [baseType, setBaseType] = useState("string");
  const [optional, setOptional] = useState(true);
  const [list, setList] = useState(false);
  const [defaultText, setDefaultText] = useState("");
  const [indexName, setIndexName] = useState("");
  const [indexFields, setIndexFields] = useState("");
  const [unique, setUnique] = useState(false);
  const [busy, setBusy] = useState(false);

  async function act(work: (token: string) => Promise<StorageTable>, failure: string, message?: string) {
    setBusy(true);
    onError(null);
    try {
      onChanged(await work(await getAccessToken()), message);
      return true;
    } catch (reason) {
      onError(formatApiError(reason, failure));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function addField(event: React.FormEvent) {
    event.preventDefault();
    const issue = fieldNameProblem(fieldName.trim());
    if (issue) {
      onError(issue);
      return;
    }
    const ok = await act(
      (token) =>
        defineField(token, storageId, table.name, {
          name: fieldName.trim(),
          type: fieldType(baseType, { optional, list }),
          has_default: defaultText.trim() !== "",
          default: defaultText.trim() !== "" ? parseDefault(defaultText.trim()) : undefined,
        }),
      "Couldn't define the field",
      `Field ${fieldName.trim()} defined`,
    );
    if (ok) {
      setFieldName("");
      setDefaultText("");
    }
  }

  async function addIndex(event: React.FormEvent) {
    event.preventDefault();
    const fields = indexFields
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (!indexName.trim() || !fields.length) {
      onError("Name the index and list its fields");
      return;
    }
    const ok = await act(
      (token) => defineIndex(token, storageId, table.name, { name: indexName.trim(), fields, unique }),
      "Couldn't create the index",
      `Index ${indexName.trim()} created`,
    );
    if (ok) {
      setIndexName("");
      setIndexFields("");
      setUnique(false);
    }
  }

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
        <h2 className="text-sm font-semibold">Table definition</h2>
        <div className="flex items-end gap-2">
          <div className="flex-1">
            <Label htmlFor="st-schema-mode">Schema</Label>
            <Select id="st-schema-mode" value={mode} onChange={(event) => setMode(event.target.value as SchemaMode)}>
              <option value="schemaless">Schemaless: any fields</option>
              <option value="schemafull">Schemafull: defined fields only</option>
            </Select>
          </div>
          <Button
            variant="secondary"
            icon={<SaveIcon />}
            disabled={busy || mode === table.schema_mode}
            onClick={() => void act((token) => updateTable(token, storageId, table.name, mode), "Couldn't save", "Saved")}
          >
            Save
          </Button>
        </div>
        <pre className="overflow-auto rounded-md bg-fog/60 px-3 py-2 font-mono text-xs">
          {[
            `DEFINE TABLE ${table.name} ${table.schema_mode.toUpperCase()};`,
            ...table.fields.map(
              (item) =>
                `DEFINE FIELD ${item.name} ON ${table.name} TYPE ${item.type}${
                  "default" in item ? ` DEFAULT ${JSON.stringify(item.default)}` : ""
                };`,
            ),
            ...table.indexes.map(
              (item) =>
                `DEFINE INDEX ${item.name} ON ${table.name} FIELDS ${item.fields.join(", ")}${item.unique ? " UNIQUE" : ""};`,
            ),
          ].join("\n")}
        </pre>
      </section>

      <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
        <h2 className="text-sm font-semibold">Fields</h2>
        <ul className="space-y-1" aria-label="Fields">
          {table.fields.map((item) => (
            <li key={item.name} className="flex items-center justify-between gap-2 text-sm">
              <span className="min-w-0 truncate">
                <span className="font-mono">{item.name}</span>{" "}
                <span className="font-mono text-xs text-slate-muted">{item.type}</span>
                {"default" in item ? (
                  <span className="text-xs text-slate-muted"> · default {JSON.stringify(item.default)}</span>
                ) : null}
              </span>
              <Button
                size="icon"
                variant="danger"
                aria-label={`Remove field ${item.name}`}
                disabled={busy}
                onClick={() =>
                  void act((token) => removeField(token, storageId, table.name, item.name), "Couldn't remove the field")
                }
              >
                <TrashIcon />
              </Button>
            </li>
          ))}
          {!table.fields.length ? (
            <li className="text-xs text-slate-muted">
              {table.schema_mode === "schemafull"
                ? "No fields yet: define them before writing records."
                : "No fields defined. Records can have any fields; defined ones are checked."}
            </li>
          ) : null}
        </ul>
        <form className="grid gap-2 border-t border-line pt-3 sm:grid-cols-2" onSubmit={(event) => void addField(event)}>
          <div>
            <Label htmlFor="st-field-name">Field</Label>
            <Input
              id="st-field-name"
              className="font-mono"
              value={fieldName}
              placeholder="address.city"
              onChange={(event) => setFieldName(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="st-field-type">Type</Label>
            <Select id="st-field-type" value={baseType} onChange={(event) => setBaseType(event.target.value)}>
              {FIELD_TYPES.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="st-field-default" hint="Optional, JSON">
              Default
            </Label>
            <Input
              id="st-field-default"
              className="font-mono"
              value={defaultText}
              placeholder='"open"'
              onChange={(event) => setDefaultText(event.target.value)}
            />
          </div>
          <div className="flex flex-col justify-end gap-1 text-sm">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={optional} onChange={(event) => setOptional(event.target.checked)} />
              Optional
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={list} onChange={(event) => setList(event.target.checked)} />
              A list of these
            </label>
          </div>
          <div className="sm:col-span-2">
            <Button type="submit" variant="secondary" icon={<PlusIcon />} disabled={busy}>
              Define field
            </Button>
            <FieldHint>Type {fieldType(baseType, { optional, list })}</FieldHint>
          </div>
        </form>
      </section>

      <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4 lg:col-span-2">
        <h2 className="text-sm font-semibold">Indexes</h2>
        <ul className="space-y-1" aria-label="Indexes">
          {table.indexes.map((item) => (
            <li key={item.name} className="flex items-center justify-between gap-2 text-sm">
              <span>
                <span className="font-mono">{item.name}</span>{" "}
                <span className="text-xs text-slate-muted">on {item.fields.join(", ")}</span>{" "}
                {item.unique ? <Badge tone="info">unique</Badge> : null}
              </span>
              <Button
                size="icon"
                variant="danger"
                aria-label={`Remove index ${item.name}`}
                disabled={busy}
                onClick={() =>
                  void act((token) => removeIndex(token, storageId, table.name, item.name), "Couldn't remove the index")
                }
              >
                <TrashIcon />
              </Button>
            </li>
          ))}
          {!table.indexes.length ? (
            <li className="text-xs text-slate-muted">
              No indexes. Every field can be searched already; a unique index stops two records sharing a value.
            </li>
          ) : null}
        </ul>
        <form className="grid gap-2 sm:grid-cols-[1fr_2fr_auto_auto] sm:items-end" onSubmit={(event) => void addIndex(event)}>
          <div>
            <Label htmlFor="st-index-name">Index</Label>
            <Input
              id="st-index-name"
              className="font-mono"
              value={indexName}
              placeholder="by_email"
              onChange={(event) => setIndexName(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="st-index-fields">Fields</Label>
            <Input
              id="st-index-fields"
              className="font-mono"
              value={indexFields}
              placeholder="email"
              onChange={(event) => setIndexFields(event.target.value)}
            />
          </div>
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input type="checkbox" checked={unique} onChange={(event) => setUnique(event.target.checked)} />
            Unique
          </label>
          <Button type="submit" variant="secondary" icon={<PlusIcon />} disabled={busy}>
            Create index
          </Button>
        </form>
      </section>
    </div>
  );
}

function DataTab({
  storageId,
  table,
  onError,
  onCount,
}: {
  storageId: string;
  table: StorageTable;
  onError: (message: string | null) => void;
  onCount: (count: number) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [items, setItems] = useState<StorageRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<{ key: string | null; id: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (at: number) => {
      setLoading(true);
      try {
        const page = await listRecords(await getAccessToken(), storageId, table.name, {
          limit: PAGE,
          offset: at,
        });
        setItems(page.items);
        setTotal(page.total);
        onCount(page.total);
      } catch (reason) {
        onError(formatApiError(reason, "Couldn't load records"));
      } finally {
        setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [getAccessToken, storageId, table.name],
  );

  useEffect(() => {
    void load(offset);
  }, [load, offset]);

  async function save() {
    if (!editing) return;
    const parsed = parseRecord(editing.text);
    if ("problem" in parsed) {
      onError(parsed.problem);
      return;
    }
    setBusy(true);
    onError(null);
    try {
      const token = await getAccessToken();
      if (editing.key) {
        await updateRecord(token, storageId, table.name, editing.key, parsed.value);
      } else {
        await createRecord(token, storageId, table.name, { id: editing.id, data: parsed.value });
      }
      setEditing(null);
      await load(offset);
    } catch (reason) {
      onError(formatApiError(reason, "Couldn't save the record"));
    } finally {
      setBusy(false);
    }
  }

  async function remove(record: StorageRecord) {
    if (!window.confirm(`Delete ${record.id}?`)) return;
    try {
      await deleteRecord(await getAccessToken(), storageId, table.name, record.key);
      await load(offset);
    } catch (reason) {
      onError(formatApiError(reason, "Couldn't delete the record"));
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-slate-muted">
          {loading ? "Loading…" : total ? `${offset + 1}–${Math.min(total, offset + items.length)} of ${total}` : "No records"}
        </p>
        <Button
          variant="secondary"
          size="sm"
          icon={<PlusIcon />}
          onClick={() => setEditing({ key: null, id: "", text: "{\n  \n}" })}
        >
          New record
        </Button>
      </div>
      {editing ? (
        <section className="space-y-2 rounded-xl border border-teal/40 bg-raised/40 p-4" aria-label="Record editor">
          <h2 className="text-sm font-semibold">{editing.key ? `Edit ${table.name}:${editing.key}` : "New record"}</h2>
          {editing.key ? null : (
            <div className="max-w-xs">
              <Label htmlFor="st-record-id" hint="Optional">
                Id
              </Label>
              <Input
                id="st-record-id"
                className="font-mono"
                value={editing.id}
                placeholder="lead_1"
                onChange={(event) => setEditing({ ...editing, id: event.target.value })}
              />
            </div>
          )}
          <Label htmlFor="st-record-json">Record (JSON)</Label>
          <Textarea
            id="st-record-json"
            rows={10}
            spellCheck={false}
            className="font-mono text-xs"
            value={editing.text}
            onChange={(event) => setEditing({ ...editing, text: event.target.value })}
          />
          <div className="flex gap-2">
            <Button variant="accent" icon={<SaveIcon />} disabled={busy} onClick={() => void save()}>
              {busy ? "Saving…" : "Save record"}
            </Button>
            <Button variant="secondary" onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </div>
        </section>
      ) : null}
      <section className="table-shell rounded-xl">
        <ul aria-label="Records">
          {items.map((record) => (
            <li
              key={record.id}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3 border-b border-line/60 px-4 py-2.5 last:border-0"
            >
              <div className="min-w-0">
                <p className="font-mono text-sm font-medium">{record.id}</p>
                <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-xs text-slate-muted">
                  {JSON.stringify(record.data)}
                </pre>
                <p className="mt-1 text-xs text-slate-muted">
                  {formatBytes(record.size_bytes)} · updated {formatRelative(record.updated_at)} by {record.updated_by}
                </p>
              </div>
              <div className="flex gap-0.5">
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={`Edit ${record.id}`}
                  onClick={() => setEditing({ key: record.key, id: record.key, text: JSON.stringify(record.data, null, 2) })}
                >
                  <PencilIcon />
                </Button>
                <Button size="icon" variant="danger" aria-label={`Delete ${record.id}`} onClick={() => void remove(record)}>
                  <TrashIcon />
                </Button>
              </div>
            </li>
          ))}
          {!items.length && !loading ? (
            <li className="px-4 py-8 text-center text-sm text-slate-muted">No records yet.</li>
          ) : null}
        </ul>
        {total > PAGE ? (
          <div className="flex justify-end gap-2 border-t border-line px-4 py-2">
            <Button size="sm" variant="secondary" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
              Previous
            </Button>
            <Button size="sm" variant="secondary" disabled={offset + PAGE >= total || loading} onClick={() => setOffset(offset + PAGE)}>
              Next
            </Button>
          </div>
        ) : null}
      </section>
    </div>
  );
}
