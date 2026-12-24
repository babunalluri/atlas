import { Link, useRouter } from "@/i18n/navigation";
import { useCallback, useEffect, useState } from "react";

import { AuditTab } from "@/components/memory/MemoryHome";
import { Notice, Tabs } from "@/components/storages/StorageDetail";
import { Badge } from "@/components/ui/Badge";
import { BackLink } from "@/components/ui/BackLink";
import { Button } from "@/components/ui/Button";
import { FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import { CloseIcon, PencilIcon, PlusIcon, SaveIcon, TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import { listPeople, type Person } from "@/lib/api/impressions";
import {
  FACT_KINDS,
  MAX_FACT_CHARS,
  MAX_PROMPT_CHARS,
  SETTING_FIELDS,
  addFact,
  changedKeys,
  deleteFact,
  deleteGroup,
  embedGroup,
  factStatus,
  getGroup,
  getSettings,
  listEntities,
  listFacts,
  markOutdated,
  plural,
  restoreDefaults,
  restoreFact,
  saveSettings,
  settingsProblems,
  updateFact,
  updateGroup,
  type FactFilter,
  type FactKind,
  type GroupSettings,
  type MemoryEntity,
  type MemoryFact,
  type MemoryGroupDetail,
  type SettingsInfo,
} from "@/lib/api/memory";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

type Tab = "facts" | "entities" | "settings" | "audit";
const TABS: Array<{ key: Tab; label: string }> = [
  { key: "facts", label: "Memories" },
  { key: "entities", label: "People & things" },
  { key: "settings", label: "Settings" },
  { key: "audit", label: "Audit" },
];
const PAGE = 25;

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="th-label mb-1">{label}</p>
      <p className="text-lg font-semibold tabular-nums">{value}</p>
    </div>
  );
}

export function GroupDetail({ initial }: { initial: MemoryGroupDetail }) {
  const { getAccessToken } = useAgentOsToken();
  const router = useRouter();
  const [row, setRow] = useState(initial);
  const [tab, setTab] = useState<Tab>("facts");
  const [entity, setEntity] = useState<MemoryEntity | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setRow(await getGroup(await getAccessToken(), row.id));
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't reload the group"));
    }
  }, [getAccessToken, row.id]);

  async function remove() {
    if (!window.confirm(`Delete ${row.name} and everything it remembers?`)) return;
    try {
      await deleteGroup(await getAccessToken(), row.id);
      router.push("/admin/memory");
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't delete the group"));
    }
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <BackLink href="/admin/memory" label="Back to memory" />
          <div className="mt-1 flex items-center gap-2">
            <h1 className="truncate font-display text-2xl font-semibold tracking-tight">{row.name}</h1>
            {row.is_default ? <Badge tone="info">Default</Badge> : null}
            {row.customized ? <Badge tone="neutral">Custom settings</Badge> : null}
          </div>
          <p className="mt-0.5 text-sm text-slate-muted">
            <span className="font-mono">{row.slug}</span>
            {row.description ? ` · ${row.description}` : ""}
          </p>
        </div>
        {row.is_default ? null : (
          <Button variant="danger" size="sm" icon={<TrashIcon />} onClick={() => void remove()}>
            Delete group
          </Button>
        )}
      </header>

      <section className="grid grid-cols-2 gap-4 rounded-xl border border-line bg-raised/40 p-4 sm:grid-cols-5">
        <Fact label="Shared facts" value={row.shared_facts.toLocaleString()} />
        <Fact label="Personal facts" value={row.personal_facts.toLocaleString()} />
        <Fact label="Waiting to be shared" value={row.requested.toLocaleString()} />
        <Fact label="People & things" value={row.entities.toLocaleString()} />
        <Fact label="Used by" value={plural(row.used_by, "agent or team", "agents and teams")} />
      </section>

      <Notice error={error} />
      <Tabs label="Memory group" tabs={TABS} value={tab} onChange={setTab} />
      {tab === "facts" ? (
        <FactsTab group={row} entity={entity} onEntity={setEntity} onChanged={reload} />
      ) : null}
      {tab === "entities" ? (
        <EntitiesTab
          group={row}
          onPick={(item) => {
            setEntity(item);
            setTab("facts");
          }}
        />
      ) : null}
      {tab === "settings" ? <SettingsTab group={row} onSaved={setRow} /> : null}
      {tab === "audit" ? <AuditTab groupId={row.id} /> : null}
    </div>
  );
}

// ---- memories -------------------------------------------------------------------------------

function FactsTab({
  group,
  entity,
  onEntity,
  onChanged,
}: {
  group: MemoryGroupDetail;
  entity: MemoryEntity | null;
  onEntity: (entity: MemoryEntity | null) => void;
  onChanged: () => Promise<void>;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [q, setQ] = useState("");
  const [scope, setScope] = useState<FactFilter>("all");
  const [person, setPerson] = useState("");
  const [people, setPeople] = useState<Person[]>([]);
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<MemoryFact[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string; kind: FactKind } | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ fact: "", kind: "other" as FactKind, subject: "", relation: "", object: "" });

  useEffect(() => {
    void (async () => {
      try {
        setPeople(await listPeople(await getAccessToken()));
      } catch {
        setPeople([]);
      }
    })();
  }, [getAccessToken]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const page = await listFacts(await getAccessToken(), group.id, {
        q,
        scope,
        person: person || undefined,
        entityId: entity?.id,
        limit: PAGE,
        offset,
      });
      setItems(page.items);
      setTotal(page.total);
      setError(null);
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't load the facts"));
    } finally {
      setLoading(false);
    }
  }, [getAccessToken, group.id, q, scope, person, entity, offset]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 250);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function act(work: (token: string) => Promise<unknown>, failed: string, done?: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work(await getAccessToken());
      if (done) setNotice(done);
      await Promise.all([load(), onChanged()]);
      return true;
    } catch (reason) {
      setError(formatApiError(reason, failed));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add(event: React.FormEvent) {
    event.preventDefault();
    const fact = draft.fact.trim();
    if (!fact) return setError("Write the fact.");
    if (fact.length > MAX_FACT_CHARS) return setError(`A fact is at most ${MAX_FACT_CHARS.toLocaleString()} characters.`);
    const ok = await act(
      (token) =>
        addFact(token, group.id, {
          fact,
          kind: draft.kind,
          subject: draft.subject.trim(),
          relation: draft.relation.trim(),
          object: draft.object.trim(),
        }),
      "Couldn't add the fact",
      "Added and shared with everyone using the group",
    );
    if (ok) {
      setDraft({ fact: "", kind: "other", subject: "", relation: "", object: "" });
      setAdding(false);
    }
  }

  async function embed() {
    setBusy(true);
    setError(null);
    try {
      const result = await embedGroup(await getAccessToken(), group.id);
      setNotice(result.embedded ? `Prepared ${plural(result.embedded, "fact")} for recall by meaning` : "Every fact is ready");
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't prepare the facts"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_12rem_12rem_auto] sm:items-end">
        <Input
          value={q}
          aria-label="Search facts"
          placeholder="Search facts…"
          onChange={(event) => {
            setQ(event.target.value);
            setOffset(0);
          }}
        />
        <Select
          aria-label="Show"
          value={scope}
          onChange={(event) => {
            setScope(event.target.value as FactFilter);
            setOffset(0);
          }}
        >
          <option value="all">All current facts</option>
          <option value="shared">Shared</option>
          <option value="personal">Personal</option>
          <option value="requested">Waiting to be shared</option>
          <option value="outdated">Outdated</option>
        </Select>
        <Select
          aria-label="Person"
          value={person}
          onChange={(event) => {
            setPerson(event.target.value);
            setOffset(0);
          }}
        >
          <option value="">Everyone</option>
          {people.map((item) => (
            <option key={item.user_id} value={item.user_id}>
              {item.label}
            </option>
          ))}
        </Select>
        {adding ? null : (
          <Button variant="accent" icon={<PlusIcon />} onClick={() => setAdding(true)}>
            Add a fact
          </Button>
        )}
      </div>
      {entity ? (
        <p className="flex items-center gap-2 text-sm">
          About <Badge tone="info">{entity.name}</Badge>
          <button
            type="button"
            className="rounded p-0.5 text-slate-muted hover:bg-mist hover:text-ink"
            aria-label="Show facts about everything"
            onClick={() => onEntity(null)}
          >
            <CloseIcon />
          </button>
        </p>
      ) : null}

      {adding ? (
        <form
          onSubmit={(event) => void add(event)}
          className="space-y-3 rounded-xl border border-teal/40 bg-raised/40 p-4"
          aria-label="New fact"
        >
          <div>
            <Label htmlFor="mem-fact" hint="Shared with every run that reads the group">
              Fact
            </Label>
            <Textarea
              id="mem-fact"
              rows={2}
              value={draft.fact}
              maxLength={MAX_FACT_CHARS}
              placeholder="Refunds over ₹5,000 need a manager's approval."
              onChange={(event) => setDraft({ ...draft, fact: event.target.value })}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-4">
            <div>
              <Label htmlFor="mem-kind">Kind</Label>
              <Select
                id="mem-kind"
                value={draft.kind}
                onChange={(event) => setDraft({ ...draft, kind: event.target.value as FactKind })}
              >
                {FACT_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {kind[0].toUpperCase() + kind.slice(1)}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="mem-subject" hint="Optional">
                About
              </Label>
              <Input
                id="mem-subject"
                value={draft.subject}
                placeholder="Acme Corp"
                onChange={(event) => setDraft({ ...draft, subject: event.target.value })}
              />
            </div>
            <div>
              <Label htmlFor="mem-relation" hint="Optional">
                Relation
              </Label>
              <Input
                id="mem-relation"
                value={draft.relation}
                placeholder="renews_in"
                onChange={(event) => setDraft({ ...draft, relation: event.target.value })}
              />
            </div>
            <div>
              <Label htmlFor="mem-object" hint="Optional">
                Related to
              </Label>
              <Input
                id="mem-object"
                value={draft.object}
                placeholder="March"
                onChange={(event) => setDraft({ ...draft, object: event.target.value })}
              />
            </div>
          </div>
          <div className="flex gap-2">
            <Button type="submit" variant="accent" icon={<SaveIcon />} disabled={busy}>
              Save fact
            </Button>
            <Button type="button" variant="secondary" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}

      <Notice error={error} notice={notice} />

      <section className="table-shell rounded-xl">
        <ul aria-label="Facts">
          {items.map((item) => {
            const status = factStatus(item);
            const isEditing = editing?.id === item.id;
            return (
              <li key={item.id} className="grid gap-3 border-b border-line/60 px-4 py-3 last:border-0 md:grid-cols-[minmax(0,1fr)_auto]">
                <div className="min-w-0">
                  {isEditing ? (
                    <div className="space-y-2">
                      <Textarea
                        aria-label="Edit fact"
                        rows={2}
                        value={editing.text}
                        maxLength={MAX_FACT_CHARS}
                        onChange={(event) => setEditing({ ...editing, text: event.target.value })}
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <Select
                          aria-label="Kind"
                          className="w-40"
                          value={editing.kind}
                          onChange={(event) => setEditing({ ...editing, kind: event.target.value as FactKind })}
                        >
                          {FACT_KINDS.map((kind) => (
                            <option key={kind} value={kind}>
                              {kind[0].toUpperCase() + kind.slice(1)}
                            </option>
                          ))}
                        </Select>
                        <Button
                          size="sm"
                          variant="accent"
                          disabled={busy}
                          onClick={() =>
                            void act(
                              (token) => updateFact(token, item.id, { fact: editing.text, kind: editing.kind }),
                              "Couldn't save the fact",
                              "Saved",
                            ).then((ok) => ok && setEditing(null))
                          }
                        >
                          Save fact
                        </Button>
                        <Button size="sm" variant="secondary" onClick={() => setEditing(null)}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <p className={item.invalid_at ? "text-sm text-slate-muted line-through" : "text-sm"}>{item.fact}</p>
                  )}
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-slate-muted">
                    <Badge tone={status.tone} uppercase={false}>
                      {status.label}
                    </Badge>
                    <Badge tone="neutral" uppercase={false}>
                      {item.kind}
                    </Badge>
                    {item.subject ? (
                      <span className="font-mono">
                        {item.subject}
                        {item.relation ? ` —${item.relation}→ ` : ""}
                        {item.object ?? ""}
                      </span>
                    ) : null}
                    <span>
                      {item.origin === "learned"
                        ? `Learned${item.source_name ? ` by ${item.source_name}` : ""}${item.owner_label ? ` from ${item.owner_label}` : ""}`
                        : `Added by ${item.created_by}`}{" "}
                      {formatRelative(item.created_at)}
                    </span>
                    {item.use_count ? <span>· recalled {plural(item.use_count, "time")}</span> : null}
                    {item.replaces_fact ? <span>· would replace “{item.replaces_fact}”</span> : null}
                  </div>
                </div>
                {isEditing ? null : (
                  <div className="flex items-start gap-1">
                    {item.invalid_at ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void act((token) => restoreFact(token, item.id), "Couldn't restore the fact", "Restored")}
                      >
                        Restore
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="icon"
                          variant="ghost"
                          aria-label={`Edit “${item.fact}”`}
                          onClick={() => setEditing({ id: item.id, text: item.fact, kind: item.kind })}
                        >
                          <PencilIcon />
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busy}
                          aria-label={`Mark “${item.fact}” outdated`}
                          onClick={() =>
                            void act((token) => markOutdated(token, item.id), "Couldn't mark it outdated", "Marked outdated")
                          }
                        >
                          Outdated
                        </Button>
                      </>
                    )}
                    <Button
                      size="icon"
                      variant="danger"
                      aria-label={`Delete “${item.fact}”`}
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm("Delete this fact for good?")) {
                          void act((token) => deleteFact(token, item.id), "Couldn't delete the fact", "Deleted");
                        }
                      }}
                    >
                      <TrashIcon />
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
          {!loading && items.length === 0 ? (
            <li className="px-4 py-10 text-center text-sm text-slate-muted">
              {q || scope !== "all" || person || entity
                ? "No facts match."
                : "Nothing remembered yet. Turn on Memory learning for an agent or team, or add a fact."}
            </li>
          ) : null}
        </ul>
      </section>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-muted">
          {loading ? "Loading…" : total ? `${offset + 1}–${Math.min(total, offset + items.length)} of ${total}` : ""}
        </p>
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void embed()}>
            Prepare recall by meaning
          </Button>
          <Button size="sm" variant="secondary" disabled={offset === 0 || loading} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            Previous
          </Button>
          <Button size="sm" variant="secondary" disabled={offset + PAGE >= total || loading} onClick={() => setOffset(offset + PAGE)}>
            Next
          </Button>
        </div>
      </div>
    </div>
  );
}

// ---- people and things ----------------------------------------------------------------------

function EntitiesTab({ group, onPick }: { group: MemoryGroupDetail; onPick: (entity: MemoryEntity) => void }) {
  const { getAccessToken } = useAgentOsToken();
  const [q, setQ] = useState("");
  const [items, setItems] = useState<MemoryEntity[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          setItems((await listEntities(await getAccessToken(), group.id, q)).items);
        } catch (reason) {
          setError(formatApiError(reason, "Couldn't load people and things"));
        }
      })();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [getAccessToken, group.id, q]);

  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-muted">
        The people, organisations, products, places and ideas facts are about. Open one to see its facts.
      </p>
      <Input value={q} aria-label="Search people and things" placeholder="Search…" onChange={(event) => setQ(event.target.value)} />
      <Notice error={error} />
      <section className="table-shell rounded-xl">
        <ul aria-label="People and things">
          {(items ?? []).map((item) => (
            <li key={item.id} className="flex items-center justify-between gap-3 border-b border-line/60 px-4 py-2.5 last:border-0">
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 text-sm font-medium">
                  {item.name}
                  <Badge tone="neutral" uppercase={false}>
                    {item.kind}
                  </Badge>
                </p>
                {item.summary ? <p className="truncate text-xs text-slate-muted">{item.summary}</p> : null}
              </div>
              <Button size="sm" variant="secondary" onClick={() => onPick(item)} aria-label={`Show facts about ${item.name}`}>
                {plural(item.facts, "fact")}
              </Button>
            </li>
          ))}
          {items && items.length === 0 ? (
            <li className="px-4 py-8 text-center text-sm text-slate-muted">
              {q ? "Nothing matches." : "None yet. They appear as facts name them."}
            </li>
          ) : null}
        </ul>
      </section>
    </div>
  );
}

// ---- settings -------------------------------------------------------------------------------

function SettingsTab({ group, onSaved }: { group: MemoryGroupDetail; onSaved: (row: MemoryGroupDetail) => void }) {
  const { getAccessToken } = useAgentOsToken();
  const [name, setName] = useState(group.name);
  const [description, setDescription] = useState(group.description);
  const [info, setInfo] = useState<SettingsInfo | null>(null);
  const [values, setValues] = useState<GroupSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const found = await getSettings(await getAccessToken(), group.id);
      setInfo(found);
      setValues(found.values);
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't load the settings"));
    }
  }, [getAccessToken, group.id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(work: (token: string) => Promise<SettingsInfo>, done: string, failed: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await work(await getAccessToken());
      setInfo(saved);
      setValues(saved.values);
      setNotice(done);
      onSaved(await getGroup(await getAccessToken(), group.id));
    } catch (reason) {
      setError(formatApiError(reason, failed));
    } finally {
      setBusy(false);
    }
  }

  async function saveDetails(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim()) return setError("Give the group a name.");
    setBusy(true);
    setError(null);
    try {
      onSaved(await updateGroup(await getAccessToken(), group.id, { name: name.trim(), description }));
      setNotice("Saved");
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't save"));
    } finally {
      setBusy(false);
    }
  }

  if (!values || !info) {
    return error ? <Notice error={error} /> : <p className="text-sm text-slate-muted">Loading…</p>;
  }
  const problems = settingsProblems(values);
  const unsaved = changedKeys(values, info.values);
  const groups = ["Extraction", "Conversation evidence", "Retrieval"] as const;

  return (
    <div className="space-y-5">
      <Notice error={error} notice={notice} />
      <form onSubmit={(event) => void saveDetails(event)} className="grid gap-3 rounded-xl border border-line bg-raised/40 p-4 sm:grid-cols-2">
        <div>
          <Label htmlFor="mem-edit-name">Name</Label>
          <Input id="mem-edit-name" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
        </div>
        <div>
          <Label htmlFor="mem-edit-description">Description</Label>
          <Input id="mem-edit-description" value={description} onChange={(event) => setDescription(event.target.value)} />
        </div>
        <div className="sm:col-span-2">
          <Button type="submit" variant="secondary" disabled={busy}>
            Save name and description
          </Button>
        </div>
      </form>

      <section className="space-y-4 rounded-xl border border-line bg-raised/40 p-4" aria-label="Group behaviour">
        <div>
          <h2 className="text-sm font-semibold">Group behaviour</h2>
          <p className="mt-0.5 text-xs text-slate-muted">
            Applies to every agent and team using this group. Prompt changes apply to the next learning pass,
            evidence limits to newly read conversations, retrieval limits to the next recall. Memories already
            kept stay as they are.
          </p>
        </div>
        <div>
          <Label htmlFor="mem-prompt">Entity and relationship extraction prompt</Label>
          <Textarea
            id="mem-prompt"
            rows={12}
            className="font-mono text-xs"
            value={values.extraction_prompt}
            onChange={(event) => setValues({ ...values, extraction_prompt: event.target.value })}
          />
          <FieldHint>
            {values.extraction_prompt.length.toLocaleString()} of {MAX_PROMPT_CHARS.toLocaleString()} characters used
            {problems.extraction_prompt ? ` · ${problems.extraction_prompt}` : ""}
          </FieldHint>
          <details className="mt-1 text-xs text-slate-muted">
            <summary className="cursor-pointer select-none">Show the default prompt</summary>
            <pre className="mt-1 whitespace-pre-wrap rounded-md border border-line p-2 font-mono">{info.defaults.extraction_prompt}</pre>
          </details>
        </div>
        {groups.map((section) => (
          <fieldset key={section} className="grid gap-3 sm:grid-cols-3">
            <legend className="th-label mb-1 sm:col-span-3">{section}</legend>
            {SETTING_FIELDS.filter((field) => field.group === section).map((field) => (
              <div key={field.key}>
                <Label htmlFor={`mem-${field.key}`} hint={field.hint}>
                  {field.label}
                </Label>
                <Input
                  id={`mem-${field.key}`}
                  type="number"
                  min={field.min}
                  max={field.max}
                  step={field.step}
                  value={Number.isFinite(values[field.key]) ? values[field.key] : ""}
                  onChange={(event) => setValues({ ...values, [field.key]: Number(event.target.value) })}
                />
                <FieldHint>
                  {problems[field.key] ??
                    (values[field.key] === info.defaults[field.key]
                      ? "Default"
                      : `Default ${info.defaults[field.key].toLocaleString()}`)}
                </FieldHint>
              </div>
            ))}
          </fieldset>
        ))}
        <p className="text-xs text-slate-muted">
          Deduplication and dating of facts stay on: the same words are never kept twice, and a corrected fact is
          marked outdated, not lost.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="accent"
            icon={<SaveIcon />}
            disabled={busy || Object.keys(problems).length > 0 || unsaved.length === 0}
            onClick={() => void run((token) => saveSettings(token, group.id, values), "Settings saved", "Couldn't save the settings")}
          >
            Save settings
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => void load().then(() => setNotice("Reloaded the saved settings"))}>
            Reload saved settings
          </Button>
          <Button
            variant="ghost"
            disabled={busy || info.changed.length === 0}
            onClick={() => {
              if (window.confirm("Restore the default settings? Memories are kept.")) {
                void run((token) => restoreDefaults(token, group.id), "Defaults restored", "Couldn't restore the defaults");
              }
            }}
          >
            Restore defaults
          </Button>
        </div>
      </section>

      <section className="rounded-xl border border-line bg-raised/40 p-4">
        <h2 className="text-sm font-semibold">Used by</h2>
        {group.used_by_list.length ? (
          <ul className="mt-2 space-y-1 text-sm" aria-label="Used by">
            {group.used_by_list.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center gap-2">
                <Link
                  href={item.kind === "agent" ? `/admin/agents/${item.id}` : `/admin/teams/${item.id}`}
                  className="font-medium hover:underline"
                >
                  {item.name}
                </Link>
                <Badge tone="neutral" uppercase={false}>
                  {item.kind}
                </Badge>
                {item.learning ? <Badge tone="info" uppercase={false}>learns</Badge> : null}
                {item.retrieval ? <Badge tone="success" uppercase={false}>recalls</Badge> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-sm text-slate-muted">
            No agent or team uses this group yet. Turn on Memory learning or retrieval in their settings
            {group.is_default ? "" : " and choose this group"}.
          </p>
        )}
      </section>
    </div>
  );
}
