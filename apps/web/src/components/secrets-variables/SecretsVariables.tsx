import { useMemo, useState } from "react";

import { AdminFormDialog } from "@/components/ui/AdminFormDialog";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, FieldHint, Input, Label, Textarea } from "@/components/ui/Field";
import { CloseIcon, PencilIcon, PlusIcon, SaveIcon, TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  codeFor,
  createOrgValue,
  deleteOrgValue,
  nameProblem,
  updateOrgValue,
  type OrgValue,
  type PlatformValue,
  type ValueKind,
} from "@/lib/api/secrets-variables";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

type Tab = "secret" | "variable" | "platform";

const TABS: Array<{ key: Tab; label: string }> = [
  { key: "secret", label: "Secrets" },
  { key: "variable", label: "Variables" },
  { key: "platform", label: "Platform" },
];

const KIND_LABEL: Record<ValueKind, string> = { secret: "secret", variable: "variable" };

const EXPOSURE_LABEL: Record<PlatformValue["exposure"], string> = {
  platform_tools: "Platform tools only",
  all_tools: "All tools, including your code",
};

const MASK = "••••••••";

function initialTab(): Tab {
  if (typeof window === "undefined") return "secret";
  const wanted = new URLSearchParams(window.location.search).get("tab");
  return TABS.some((tab) => tab.key === wanted) ? (wanted as Tab) : "secret";
}

type Draft =
  | { mode: "create"; kind: ValueKind; name?: string; orgOverride?: boolean }
  | { mode: "edit"; row: OrgValue };

/** The org's secrets and variables for its Python tools, and the platform's shared ones. */
export function SecretsVariables({
  initialValues,
  platform: initialPlatform,
}: {
  initialValues: OrgValue[];
  platform: PlatformValue[];
}) {
  const [values, setValues] = useState(initialValues);
  const [platform, setPlatform] = useState(initialPlatform);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [q, setQ] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<OrgValue | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function choose(next: Tab) {
    setTab(next);
    setQ("");
    const url = new URL(window.location.href);
    if (next === "secret") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(window.history.state, "", url);
  }

  const counts: Record<Tab, number> = {
    secret: values.filter((row) => row.kind === "secret").length,
    variable: values.filter((row) => row.kind === "variable").length,
    platform: platform.length,
  };

  const needle = q.trim().toLowerCase();
  const rows = useMemo(
    () =>
      values.filter(
        (row) => row.kind === tab && (!needle || row.name.toLowerCase().includes(needle)),
      ),
    [values, tab, needle],
  );

  function markPlatform(name: string, overrideId: string | null) {
    setPlatform((current) =>
      current.map((row) =>
        row.name === name ? { ...row, overridden: overrideId !== null, overrideId } : row,
      ),
    );
  }

  function saved(row: OrgValue, created: boolean) {
    setValues((current) =>
      created
        ? [...current, row].sort((a, b) => a.name.localeCompare(b.name))
        : current.map((other) => (other.id === row.id ? row : other)),
    );
    if (created) markPlatform(row.name, row.id);
    setDraft(null);
    setNotice(`${row.name} ${created ? "saved" : "updated"}`);
  }

  function editOverride(item: PlatformValue) {
    const own = values.find((row) => row.id === item.overrideId);
    if (own) setDraft({ mode: "edit", row: own });
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Secrets &amp; Variables</h1>
          <p className="mt-0.5 max-w-3xl text-sm text-slate-muted">
            Values your org&apos;s Python tools read by name, as{" "}
            <code className="mono-cell text-xs">self.pv[&quot;NAME&quot;]</code>. A tool gets only the
            values its code names. Secrets are hidden once saved; variables stay visible.
          </p>
        </div>
        {tab === "platform" ? null : (
          <Button
            variant="accent"
            size="sm"
            icon={<PlusIcon />}
            onClick={() => setDraft({ mode: "create", kind: tab })}
          >
            {tab === "secret" ? "New secret" : "New variable"}
          </Button>
        )}
      </header>

      <div role="tablist" aria-label="Secrets and variables" className="flex gap-1 border-b border-line">
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            onClick={() => choose(item.key)}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition",
              tab === item.key
                ? "border-teal text-ink"
                : "border-transparent text-slate-muted hover:text-ink",
            )}
          >
            {item.label}
            <span className="ml-1.5 text-xs text-slate-muted">{counts[item.key]}</span>
          </button>
        ))}
      </div>

      {notice ? (
        <p role="status" className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm">
          {notice}
        </p>
      ) : null}

      <section role="tabpanel" className="table-shell rounded-xl">
        {tab === "platform" ? (
          <PlatformTable
            rows={platform}
            onOverride={(item) =>
              setDraft({
                mode: "create",
                kind: item.kind,
                name: item.name,
                orgOverride: item.orgOverride,
              })
            }
            onEditOverride={editOverride}
          />
        ) : (
          <>
            <div className="border-b border-line px-4 py-3">
              <Input
                value={q}
                aria-label="Search names"
                placeholder="Search names…"
                onChange={(event) => setQ(event.target.value)}
              />
            </div>
            <div className="hidden border-b border-line px-4 py-2 md:block">
              <div className="grid grid-cols-[1.4fr_1.2fr_0.8fr_0.9fr_88px] gap-3 th-label">
                <span>Name</span>
                <span>Value</span>
                <span>Last updated</span>
                <span>Updated by</span>
                <span className="text-right">Actions</span>
              </div>
            </div>
            {rows.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-slate-muted">
                {counts[tab] === 0
                  ? tab === "secret"
                    ? "No secrets yet."
                    : "No variables yet."
                  : "No names match."}
              </p>
            ) : (
              <ul aria-label={tab === "secret" ? "Secrets" : "Variables"}>
                {rows.map((row) => (
                  <li key={row.id} className="border-b border-line/60 last:border-0">
                    <div className="grid items-center gap-3 px-4 py-2.5 md:grid-cols-[1.4fr_1.2fr_0.8fr_0.9fr_88px]">
                      <div className="min-w-0">
                        <p className="mono-cell truncate text-sm font-medium">{row.name}</p>
                        <p className="flex flex-wrap items-center gap-1.5 text-xs text-slate-muted">
                          <code className="mono-cell">{codeFor(row.name)}</code>
                          {row.overridesPlatform ? <Badge tone="info">Overrides platform</Badge> : null}
                        </p>
                      </div>
                      <p
                        className={cn(
                          "mono-cell truncate text-sm",
                          row.kind === "secret" && "text-slate-muted",
                        )}
                        title={row.kind === "variable" ? (row.value ?? "") : "Hidden"}
                      >
                        {row.kind === "secret" ? MASK : row.value}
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
          </>
        )}
      </section>

      {draft ? (
        <ValueDialog
          draft={draft}
          taken={values.map((row) => row.name)}
          onClose={() => setDraft(null)}
          onSaved={saved}
        />
      ) : null}
      {deleting ? (
        <DeleteValueDialog
          row={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setValues((current) => current.filter((row) => row.id !== deleting.id));
            markPlatform(deleting.name, null);
            setNotice(`${deleting.name} deleted`);
            setDeleting(null);
          }}
        />
      ) : null}
    </div>
  );
}

function PlatformTable({
  rows,
  onOverride,
  onEditOverride,
}: {
  rows: PlatformValue[];
  onOverride: (row: PlatformValue) => void;
  onEditOverride: (row: PlatformValue) => void;
}) {
  if (rows.length === 0) {
    return (
      <p className="px-4 py-6 text-center text-sm text-slate-muted">
        The platform shares no values with your org.
      </p>
    );
  }
  return (
    <>
      <div className="hidden border-b border-line px-4 py-2 md:block">
        <div className="grid grid-cols-[1.2fr_1.6fr_1fr_0.9fr_168px] gap-3 th-label">
          <span>Name</span>
          <span>Description</span>
          <span>Used by</span>
          <span>Value</span>
          <span className="text-right">This org</span>
        </div>
      </div>
      <ul aria-label="Platform values">
        {rows.map((row) => (
          <li key={row.name} className="border-b border-line/60 last:border-0">
            <div className="grid items-center gap-3 px-4 py-2.5 md:grid-cols-[1.2fr_1.6fr_1fr_0.9fr_168px]">
              <div className="min-w-0">
                <p className="mono-cell truncate text-sm font-medium">{row.name}</p>
                <p className="text-xs text-slate-muted">{KIND_LABEL[row.kind]}</p>
              </div>
              <p className="text-sm text-slate-muted">{row.description || "—"}</p>
              <p className="text-xs">
                {EXPOSURE_LABEL[row.exposure]}
                {row.overridden ? (
                  <span className="block text-slate-muted">
                    {row.orgOverride
                      ? "Platform tools use your value too"
                      : "Platform tools keep the platform's value"}
                  </span>
                ) : null}
              </p>
              <p className="text-xs text-slate-muted" title="Managed by the platform">
                {MASK} · managed by the platform
              </p>
              <div className="flex justify-end">
                {row.overridden ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<PencilIcon />}
                    aria-label={`Edit this org's ${row.name}`}
                    onClick={() => onEditOverride(row)}
                  >
                    Overridden
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<PlusIcon />}
                    aria-label={`Override ${row.name} in this org`}
                    onClick={() => onOverride(row)}
                  >
                    Override in this org
                  </Button>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

function ValueDialog({
  draft,
  taken,
  onClose,
  onSaved,
}: {
  draft: Draft;
  taken: string[];
  onClose: () => void;
  onSaved: (row: OrgValue, created: boolean) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const editing = draft.mode === "edit" ? draft.row : null;
  const kind = editing ? editing.kind : (draft as { kind: ValueKind }).kind;
  const fixedName = editing?.name ?? (draft.mode === "create" ? draft.name : undefined);
  const [name, setName] = useState(fixedName ?? "");
  const [value, setValue] = useState(editing?.kind === "variable" ? (editing.value ?? "") : "");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const problem = editing ? null : nameProblem(name, taken);
  const word = kind === "secret" ? "secret" : "variable";
  const title = editing
    ? `Edit ${word}`
    : fixedName
      ? `Override ${fixedName}`
      : kind === "secret"
        ? "New secret"
        : "New variable";

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (problem || !value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const token = await getAccessToken();
      if (editing) onSaved(await updateOrgValue(token, editing.id, value), false);
      else onSaved(await createOrgValue(token, { name, kind, value }), true);
    } catch (reason) {
      setError(formatApiError(reason));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog
      title={title}
      subtitle={
        editing
          ? kind === "secret"
            ? `Enter a new value for ${editing.name}. The current one stays hidden.`
            : `Change the value of ${editing.name}.`
          : fixedName
            ? draft.mode === "create" && draft.orgOverride
              ? `This org's own value replaces the platform's for your tools and the platform's tools.`
              : `This org's own value replaces the platform's for your tools. Platform tools keep the platform's value.`
            : `Tools read it as ${codeFor(name.trim() || "NAME")}.`
      }
      titleId="value-dialog-title"
      showCloseButton
      onClose={busy ? () => undefined : onClose}
    >
      <form className="space-y-3" onSubmit={(event) => void submit(event)}>
        <div>
          <Label htmlFor="value-name">Name</Label>
          <Input
            id="value-name"
            value={name}
            autoComplete="off"
            spellCheck={false}
            readOnly={fixedName !== undefined}
            placeholder={kind === "secret" ? "OPENAI_KEY" : "base_url"}
            onChange={(event) => setName(event.target.value)}
            onBlur={() => setTouched(true)}
          />
          {touched && problem ? <FieldError message={problem} /> : null}
          {!problem || !touched ? (
            <FieldHint>Letters, numbers, underscores and hyphens; start with a letter or underscore.</FieldHint>
          ) : null}
        </div>
        <div>
          <Label htmlFor="value-value">{kind === "secret" ? "Secret value" : "Value"}</Label>
          {kind === "secret" ? (
            <Input
              id="value-value"
              type="password"
              autoComplete="new-password"
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          ) : (
            <Textarea
              id="value-value"
              value={value}
              spellCheck={false}
              onChange={(event) => setValue(event.target.value)}
            />
          )}
          {touched && !value.trim() ? <FieldError message="Enter a value." /> : null}
          {kind === "secret" ? <FieldHint>Stored encrypted. No one can read it back here.</FieldHint> : null}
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

function DeleteValueDialog({
  row,
  onClose,
  onDeleted,
}: {
  row: OrgValue;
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
      await deleteOrgValue(await getAccessToken(), row.id);
      onDeleted();
    } catch (reason) {
      setError(formatApiError(reason));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog
      title={`Delete ${row.kind}`}
      subtitle={
        row.overridesPlatform
          ? `Delete ${row.name}? Tools go back to the platform's value.`
          : `Delete ${row.name}? Tools that read it get nothing from now on. This action cannot be undone.`
      }
      titleId="delete-value-title"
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
