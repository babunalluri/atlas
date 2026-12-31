import { useMemo, useState } from "react";

import { AdminFormDialog } from "@/components/ui/AdminFormDialog";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, FieldHint, Input, Label, Textarea } from "@/components/ui/Field";
import { CloseIcon, PencilIcon, PlusIcon, SaveIcon, TrashIcon } from "@/components/ui/icons";
import { Switch } from "@/components/ui/Switch";
import { formatApiError } from "@/lib/agentos/client";
import {
  createPlatformSecret,
  deletePlatformSecret,
  updatePlatformSecret,
  type Exposure,
  type PlatformSecret,
  type PlatformTool,
} from "@/lib/api/platform-secrets";
import { codeFor, nameProblem, type ValueKind } from "@/lib/api/secrets-variables";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

const TABS: Array<{ key: ValueKind; label: string }> = [
  { key: "secret", label: "Secrets" },
  { key: "variable", label: "Variables" },
];

const EXPOSURE: Record<Exposure, { label: string; hint: string }> = {
  platform_tools: {
    label: "Platform tools only",
    hint: "Only the platform's own tools receive it. Org code never sees it.",
  },
  all_tools: {
    label: "All tools, including org custom code",
    hint: "Every org's Python tools can read it by naming it. Use this only for values orgs may see.",
  },
};

const MASK = "••••••••";
const GRID = "md:grid-cols-[1.3fr_1fr_1fr_0.7fr_0.8fr_0.9fr_88px]";

type Draft = { mode: "create"; kind: ValueKind } | { mode: "edit"; row: PlatformSecret };

/** Secrets and variables the platform shares with every organization. */
export function PlatformSecrets({
  initialRows,
  tools,
}: {
  initialRows: PlatformSecret[];
  tools: PlatformTool[];
}) {
  const [rows, setRows] = useState(initialRows);
  const [tab, setTab] = useState<ValueKind>("secret");
  const [q, setQ] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<PlatformSecret | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const toolLabel = useMemo(() => new Map(tools.map((tool) => [tool.key, tool.label])), [tools]);

  const needle = q.trim().toLowerCase();
  const shown = rows.filter(
    (row) =>
      row.kind === tab &&
      (!needle ||
        row.name.toLowerCase().includes(needle) ||
        row.description.toLowerCase().includes(needle)),
  );
  const count = (kind: ValueKind) => rows.filter((row) => row.kind === kind).length;

  function saved(row: PlatformSecret, created: boolean) {
    setRows((current) =>
      created
        ? [...current, row].sort((a, b) => a.name.localeCompare(b.name))
        : current.map((other) => (other.id === row.id ? row : other)),
    );
    setDraft(null);
    setNotice(`${row.name} ${created ? "saved" : "updated"}`);
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Platform Secrets</h1>
          <p className="mt-0.5 max-w-3xl text-sm text-slate-muted">
            Values shared by every organization. Platform tools read them as{" "}
            <code className="mono-cell text-xs">context.pv[&quot;NAME&quot;]</code>; org code reads
            the ones exposed to all tools as{" "}
            <code className="mono-cell text-xs">self.pv[&quot;NAME&quot;]</code>. Secrets are hidden
            once saved.
          </p>
        </div>
        <Button
          variant="accent"
          size="sm"
          icon={<PlusIcon />}
          onClick={() => setDraft({ mode: "create", kind: tab })}
        >
          {tab === "secret" ? "New platform secret" : "New platform variable"}
        </Button>
      </header>

      <div role="tablist" aria-label="Platform secrets and variables" className="flex gap-1 border-b border-line">
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            onClick={() => {
              setTab(item.key);
              setQ("");
            }}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition",
              tab === item.key
                ? "border-teal text-ink"
                : "border-transparent text-slate-muted hover:text-ink",
            )}
          >
            {item.label}
            <span className="ml-1.5 text-xs text-slate-muted">{count(item.key)}</span>
          </button>
        ))}
      </div>

      {notice ? (
        <p role="status" className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm">
          {notice}
        </p>
      ) : null}

      <section role="tabpanel" className="table-shell rounded-xl">
        <div className="border-b border-line px-4 py-3">
          <Input
            value={q}
            aria-label="Search names"
            placeholder="Search names and descriptions…"
            onChange={(event) => setQ(event.target.value)}
          />
        </div>
        <div className="hidden border-b border-line px-4 py-2 md:block">
          <div className={cn("grid gap-3 th-label", GRID)}>
            <span>Name</span>
            <span>Exposure</span>
            <span>Tools</span>
            <span>Overridden</span>
            <span>Last updated</span>
            <span>Updated by</span>
            <span className="text-right">Actions</span>
          </div>
        </div>
        {shown.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-slate-muted">
            {count(tab) === 0
              ? tab === "secret"
                ? "No platform secrets yet."
                : "No platform variables yet."
              : "Nothing matches."}
          </p>
        ) : (
          <ul aria-label={tab === "secret" ? "Platform secrets" : "Platform variables"}>
            {shown.map((row) => (
              <li key={row.id} className="border-b border-line/60 last:border-0">
                <div className={cn("grid items-center gap-3 px-4 py-2.5", GRID)}>
                  <div className="min-w-0">
                    <p className="mono-cell truncate text-sm font-medium">{row.name}</p>
                    <p className="truncate text-xs text-slate-muted" title={row.description}>
                      {row.description || (row.kind === "secret" ? MASK : row.value)}
                    </p>
                    {row.kind === "variable" && row.description ? (
                      <p className="mono-cell truncate text-xs" title={row.value ?? ""}>
                        {row.value}
                      </p>
                    ) : null}
                  </div>
                  <div>
                    <Badge tone={row.exposure === "all_tools" ? "warning" : "info"}>
                      {EXPOSURE[row.exposure].label}
                    </Badge>
                  </div>
                  <p className="text-xs">
                    {row.tools.length
                      ? row.tools.map((key) => toolLabel.get(key) ?? key).join(", ")
                      : "All platform tools"}
                  </p>
                  <p className="text-sm" title="Organizations with their own value under this name">
                    {row.orgsWithOwnValue}
                    {row.orgOverride ? (
                      <span className="ml-1 text-xs text-slate-muted">· replaces for platform tools</span>
                    ) : null}
                  </p>
                  <p className="text-xs text-slate-muted">{formatRelative(row.updatedAt)}</p>
                  <p className="truncate text-sm">{row.updatedByLabel}</p>
                  <div className="flex justify-end gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Edit ${row.name}`}
                      title="Edit"
                      onClick={() => setDraft({ mode: "edit", row })}
                    >
                      <PencilIcon />
                    </Button>
                    <Button
                      variant="danger"
                      size="icon"
                      aria-label={`Delete ${row.name}`}
                      title="Delete"
                      onClick={() => setDeleting(row)}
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

      {draft ? (
        <PlatformSecretDialog
          draft={draft}
          tools={tools}
          taken={rows.map((row) => row.name)}
          onClose={() => setDraft(null)}
          onSaved={saved}
        />
      ) : null}
      {deleting ? (
        <DeleteDialog
          row={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setRows((current) => current.filter((row) => row.id !== deleting.id));
            setNotice(`${deleting.name} deleted`);
            setDeleting(null);
          }}
        />
      ) : null}
    </div>
  );
}

function PlatformSecretDialog({
  draft,
  tools,
  taken,
  onClose,
  onSaved,
}: {
  draft: Draft;
  tools: PlatformTool[];
  taken: string[];
  onClose: () => void;
  onSaved: (row: PlatformSecret, created: boolean) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const editing = draft.mode === "edit" ? draft.row : null;
  const kind = editing ? editing.kind : (draft as { kind: ValueKind }).kind;
  const [name, setName] = useState(editing?.name ?? "");
  const [value, setValue] = useState(editing?.kind === "variable" ? (editing.value ?? "") : "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [exposure, setExposure] = useState<Exposure>(editing?.exposure ?? "platform_tools");
  const [picked, setPicked] = useState<string[]>(editing?.tools ?? []);
  const [orgOverride, setOrgOverride] = useState(editing?.orgOverride ?? false);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const problem = editing ? null : nameProblem(name, taken);
  // A secret being edited may keep its value; anything new needs one.
  const needsValue = !editing || kind === "variable";
  const missingValue = needsValue && !value.trim();
  const word = kind === "secret" ? "secret" : "variable";

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (problem || missingValue) return;
    setBusy(true);
    setError(null);
    const input = { name, kind, value, description, exposure, tools: picked, orgOverride };
    try {
      const token = await getAccessToken();
      if (editing) onSaved(await updatePlatformSecret(token, editing.id, input), false);
      else onSaved(await createPlatformSecret(token, input), true);
    } catch (reason) {
      setError(formatApiError(reason));
      setBusy(false);
    }
  }

  function toggleTool(key: string, on: boolean) {
    setPicked((current) => (on ? [...current, key] : current.filter((item) => item !== key)));
  }

  return (
    <AdminFormDialog
      title={editing ? `Edit ${editing.name}` : `New platform ${word}`}
      subtitle={
        editing
          ? kind === "secret"
            ? "Leave the value empty to keep the current one; it stays hidden."
            : `Change ${editing.name} for every organization.`
          : `Shared by every organization. Platform tools read it as context.pv["${name.trim() || "NAME"}"]${
              exposure === "all_tools" ? `; org code as ${codeFor(name.trim() || "NAME")}` : ""
            }.`
      }
      titleId="platform-secret-title"
      showCloseButton
      onClose={busy ? () => undefined : onClose}
    >
      <form className="space-y-3" onSubmit={(event) => void submit(event)}>
        <div>
          <Label htmlFor="ps-name">Name</Label>
          <Input
            id="ps-name"
            value={name}
            autoComplete="off"
            spellCheck={false}
            readOnly={editing !== null}
            placeholder={kind === "secret" ? "database_secret_name" : "database_region"}
            onChange={(event) => setName(event.target.value)}
            onBlur={() => setTouched(true)}
          />
          {touched && problem ? <FieldError message={problem} /> : null}
        </div>
        <div>
          <Label htmlFor="ps-value">{kind === "secret" ? "Secret" : "Value"}</Label>
          {kind === "secret" ? (
            <Input
              id="ps-value"
              type="password"
              autoComplete="new-password"
              value={value}
              placeholder={editing ? "Unchanged" : ""}
              onChange={(event) => setValue(event.target.value)}
            />
          ) : (
            <Textarea
              id="ps-value"
              value={value}
              spellCheck={false}
              onChange={(event) => setValue(event.target.value)}
            />
          )}
          {touched && missingValue ? <FieldError message="Enter a value." /> : null}
          {kind === "secret" ? <FieldHint>Stored encrypted. No one can read it back here.</FieldHint> : null}
        </div>
        <div>
          <Label htmlFor="ps-description">Description</Label>
          <Textarea
            id="ps-description"
            value={description}
            maxLength={500}
            onChange={(event) => setDescription(event.target.value)}
          />
          <FieldHint>Orgs see the name and description, never the value.</FieldHint>
        </div>
        <fieldset>
          <legend className="th-label mb-1">Exposure</legend>
          {(Object.keys(EXPOSURE) as Exposure[]).map((key) => (
            <label key={key} className="flex items-start gap-2 py-1 text-sm">
              <input
                type="radio"
                name="ps-exposure"
                value={key}
                checked={exposure === key}
                onChange={() => setExposure(key)}
                className="mt-1"
              />
              <span>
                <span className="font-medium">{EXPOSURE[key].label}</span>
                <span className="block text-xs text-slate-muted">{EXPOSURE[key].hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend className="th-label mb-1">Platform tools</legend>
          {tools.length === 0 ? (
            <p className="text-xs text-slate-muted">No platform tools are installed.</p>
          ) : (
            <ul aria-label="Platform tools" className="space-y-1">
              {tools.map((tool) => (
                <li key={tool.key}>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={picked.includes(tool.key)}
                      onChange={(event) => toggleTool(tool.key, event.target.checked)}
                    />
                    {tool.label}
                    <code className="mono-cell text-xs text-slate-muted">{tool.key}</code>
                  </label>
                </li>
              ))}
            </ul>
          )}
          <FieldHint>None ticked: every platform tool receives it.</FieldHint>
        </fieldset>
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm font-medium">Let an org&apos;s own value replace it for platform tools</p>
            <p className="text-xs text-slate-muted">
              Off: platform tools always use this value, so an org can&apos;t point them, and the
              platform&apos;s other secrets they send, somewhere else. Turn on only for values that
              are safe for an org to choose.
            </p>
          </div>
          <Switch
            checked={orgOverride}
            onChange={setOrgOverride}
            label="Let an org's own value replace it for platform tools"
          />
        </div>
        {error ? <p role="alert" className="text-sm text-rose">{error}</p> : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" size="sm" icon={<CloseIcon />} disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="accent" size="sm" icon={<SaveIcon />} disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      </form>
    </AdminFormDialog>
  );
}

function DeleteDialog({
  row,
  onClose,
  onDeleted,
}: {
  row: PlatformSecret;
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
      await deletePlatformSecret(await getAccessToken(), row.id);
      onDeleted();
    } catch (reason) {
      setError(formatApiError(reason));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog
      title={`Delete ${row.name}`}
      subtitle={
        row.orgsWithOwnValue
          ? `Delete ${row.name}? Tools stop receiving it. ${row.orgsWithOwnValue} org(s) keep their own value under this name for their code.`
          : `Delete ${row.name}? Tools stop receiving it. This action cannot be undone.`
      }
      titleId="delete-platform-secret-title"
      showCloseButton
      onClose={busy ? () => undefined : onClose}
    >
      <form onSubmit={(event) => void submit(event)}>
        {error ? <p role="alert" className="mb-2 text-sm text-rose">{error}</p> : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" size="sm" icon={<CloseIcon />} disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" size="sm" icon={<TrashIcon />} disabled={busy}>
            {busy ? "Deleting…" : "Delete"}
          </Button>
        </div>
      </form>
    </AdminFormDialog>
  );
}
