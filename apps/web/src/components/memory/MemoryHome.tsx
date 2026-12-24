import { Link, useRouter } from "@/i18n/navigation";
import { useCallback, useEffect, useState } from "react";

import { MemoriesPanel } from "@/components/memories/MemoriesPanel";
import { Notice, Tabs } from "@/components/storages/StorageDetail";
import { Badge } from "@/components/ui/Badge";
import { Button, buttonClassName } from "@/components/ui/Button";
import { Input, Label, Select, Textarea } from "@/components/ui/Field";
import { PencilIcon, PlusIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  MAX_GROUPS,
  auditLabel,
  createGroup,
  decideRequest,
  listAudit,
  listRequests,
  plural,
  slugFrom,
  slugProblem,
  type AuditEntry,
  type MemoryGroup,
  type ShareRequest,
} from "@/lib/api/memory";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

export type HomeTab = "groups" | "requests" | "audit" | "personal";

const TABS: Array<{ key: HomeTab; label: string }> = [
  { key: "groups", label: "Groups" },
  { key: "requests", label: "Share requests" },
  { key: "audit", label: "Audit" },
  { key: "personal", label: "Personal memories" },
];

const ROW = "md:grid-cols-[minmax(0,1.6fr)_0.7fr_0.7fr_0.6fr_0.6fr_0.7fr_auto]";

export function MemoryHome({ initialTab, initialGroups }: { initialTab: HomeTab; initialGroups: MemoryGroup[] }) {
  const [tab, setTab] = useState<HomeTab>(initialTab);
  const waiting = initialGroups.reduce((sum, group) => sum + group.requested, 0);

  function choose(next: HomeTab) {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === "groups") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(window.history.state, "", url.toString());
  }

  return (
    <div className="space-y-4">
      <header>
        <h1 className="font-display text-2xl font-semibold tracking-tight">Memory</h1>
        <p className="mt-0.5 max-w-3xl text-sm text-slate-muted">
          Shared memory groups of people, things and facts. Agents and teams with Memory learning
          on add what they learn from conversations; with Memory retrieval on, they recall the
          closest facts while running. Learned facts stay with the person they came from until
          you approve sharing them with everyone.
        </p>
      </header>
      <Tabs
        label="Memory"
        tabs={TABS.map((item) =>
          item.key === "requests" && waiting ? { ...item, label: `${item.label} (${waiting})` } : item,
        )}
        value={tab}
        onChange={choose}
      />
      {tab === "groups" ? <GroupsTab initial={initialGroups} /> : null}
      {tab === "requests" ? <RequestsTab /> : null}
      {tab === "audit" ? <AuditTab /> : null}
      {tab === "personal" ? <MemoriesPanel embedded /> : null}
    </div>
  );
}

function GroupsTab({ initial }: { initial: MemoryGroup[] }) {
  const { getAccessToken } = useAgentOsToken();
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const full = initial.length >= MAX_GROUPS;

  async function create(event: React.FormEvent) {
    event.preventDefault();
    const finalSlug = slugTouched ? slug.trim() : slugFrom(name);
    if (!name.trim()) return setError("Give the group a name.");
    const problem = slugProblem(finalSlug);
    if (problem) return setError(`URL name: ${problem}`);
    setBusy(true);
    setError(null);
    try {
      const row = await createGroup(await getAccessToken(), {
        name: name.trim(),
        slug: finalSlug,
        description: description.trim(),
      });
      router.push(`/admin/memory/${row.id}`);
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't create the group"));
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-slate-muted">
          {plural(initial.length, "group")} · at most {MAX_GROUPS}
        </p>
        {creating ? null : (
          <Button variant="accent" icon={<PlusIcon />} disabled={full} onClick={() => setCreating(true)}>
            New group
          </Button>
        )}
      </div>
      {creating ? (
        <form
          onSubmit={(event) => void create(event)}
          className="grid gap-3 rounded-xl border border-teal/40 bg-raised/40 p-4 sm:grid-cols-2"
          aria-label="New memory group"
        >
          <div>
            <Label htmlFor="mem-name">Name</Label>
            <Input
              id="mem-name"
              value={name}
              maxLength={80}
              placeholder="Sales floor"
              onChange={(event) => {
                setName(event.target.value);
                if (!slugTouched) setSlug(slugFrom(event.target.value));
              }}
            />
          </div>
          <div>
            <Label htmlFor="mem-slug" hint="In links; can't change later">
              URL name
            </Label>
            <Input
              id="mem-slug"
              className="font-mono"
              value={slugTouched ? slug : name ? slugFrom(name) : ""}
              onChange={(event) => {
                setSlugTouched(true);
                setSlug(event.target.value.toLowerCase());
              }}
            />
          </div>
          <div className="sm:col-span-2">
            <Label htmlFor="mem-description">Description</Label>
            <Textarea
              id="mem-description"
              rows={2}
              value={description}
              placeholder="What this group remembers, and for whom"
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
          <div className="flex gap-2 sm:col-span-2">
            <Button type="submit" variant="accent" disabled={busy}>
              {busy ? "Creating…" : "Create group"}
            </Button>
            <Button type="button" variant="secondary" onClick={() => setCreating(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      <Notice error={error} />
      <section className="table-shell rounded-xl">
        <div className={`hidden gap-3 border-b border-line px-4 py-2 md:grid ${ROW}`}>
          <span className="th-label">Group</span>
          <span className="th-label">Shared facts</span>
          <span className="th-label">Personal facts</span>
          <span className="th-label">Waiting</span>
          <span className="th-label">Used by</span>
          <span className="th-label">Updated</span>
          <span className="th-label w-10 text-right">Open</span>
        </div>
        <ul aria-label="Memory groups">
          {initial.map((row) => (
            <li
              key={row.id}
              className={`grid items-center gap-3 border-b border-line/60 px-4 py-2.5 last:border-0 hover:bg-mist/70 ${ROW}`}
            >
              <Link href={`/admin/memory/${row.id}`} className="min-w-0">
                <p className="flex items-center gap-1.5 truncate text-sm font-medium">
                  {row.name}
                  {row.is_default ? <Badge tone="info">Default</Badge> : null}
                  {row.used_by ? null : <Badge tone="neutral">Not used</Badge>}
                </p>
                <p className="truncate text-xs text-slate-muted">
                  <span className="font-mono">{row.slug}</span>
                  {row.description ? ` · ${row.description}` : ""}
                </p>
              </Link>
              <p className="text-sm tabular-nums">{row.shared_facts.toLocaleString()}</p>
              <p className="text-sm tabular-nums">
                {row.personal_facts.toLocaleString()}
                {row.people ? <span className="text-xs text-slate-muted"> · {plural(row.people, "person", "people")}</span> : null}
              </p>
              <p className="text-sm tabular-nums">
                {row.requested ? <Badge tone="warning">{row.requested}</Badge> : "0"}
              </p>
              <p className="text-sm tabular-nums">{row.used_by}</p>
              <p className="mono-cell text-slate-muted">{formatRelative(row.updated_at)}</p>
              <Link
                href={`/admin/memory/${row.id}`}
                className={buttonClassName({ variant: "ghost", size: "icon" })}
                aria-label={`Open ${row.name}`}
              >
                <PencilIcon />
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function RequestsTab() {
  const { getAccessToken } = useAgentOsToken();
  const [status, setStatus] = useState<"requested" | "approved" | "rejected">("requested");
  const [items, setItems] = useState<ShareRequest[] | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems((await listRequests(await getAccessToken(), status)).items);
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't load share requests"));
    }
  }, [getAccessToken, status]);

  useEffect(() => {
    setItems(null);
    void load();
  }, [load]);

  async function decide(row: ShareRequest, approve: boolean) {
    setBusy(row.id);
    setError(null);
    setNotice(null);
    try {
      await decideRequest(await getAccessToken(), row.id, approve, notes[row.id] ?? "");
      setItems((current) => (current ?? []).filter((item) => item.id !== row.id));
      setNotice(approve ? "Shared with everyone using the group" : "Kept personal");
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't save the decision"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="max-w-2xl text-sm text-slate-muted">
          Facts learned from one person&apos;s conversation that would help everyone. Approve to
          share them with every run that reads the group; decline to keep them with that person.
          Every decision is audited.
        </p>
        <div className="w-48">
          <Label htmlFor="mem-request-status">Show</Label>
          <Select
            id="mem-request-status"
            value={status}
            onChange={(event) => setStatus(event.target.value as typeof status)}
          >
            <option value="requested">Waiting</option>
            <option value="approved">Approved</option>
            <option value="rejected">Declined</option>
          </Select>
        </div>
      </div>
      <Notice error={error} notice={notice} />
      {items === null ? <p className="text-sm text-slate-muted">Loading…</p> : null}
      {items && items.length === 0 ? (
        <p className="rounded-xl border border-line px-4 py-8 text-center text-sm text-slate-muted">
          {status === "requested" ? "Nothing is waiting to be shared." : "Nothing here yet."}
        </p>
      ) : null}
      <ul className="space-y-2" aria-label="Share requests">
        {(items ?? []).map((row) => (
          <li key={row.id} className="rounded-xl border border-line bg-raised/40 p-4">
            <p className="text-sm font-medium">{row.fact}</p>
            {row.replaces_fact ? (
              <p className="mt-1 text-xs text-amber-700">Would replace: “{row.replaces_fact}”</p>
            ) : null}
            <p className="mt-1 text-xs text-slate-muted">
              {row.group_name} · from {row.owner_label ?? "someone"}
              {row.source_name ? `, learned by ${row.source_name}` : ""} ·{" "}
              {row.share_requested_at ? formatRelative(row.share_requested_at) : ""}
              {row.source_activity_id ? (
                <>
                  {" · "}
                  <Link href={`/admin/activities/${row.source_activity_id}`} className="text-teal hover:underline">
                    Conversation
                  </Link>
                </>
              ) : null}
            </p>
            {status === "requested" ? (
              <div className="mt-3 flex flex-wrap items-end gap-2">
                <div className="min-w-64 flex-1">
                  <Label htmlFor={`mem-note-${row.id}`} hint="Optional, kept in the audit">
                    Note
                  </Label>
                  <Input
                    id={`mem-note-${row.id}`}
                    value={notes[row.id] ?? ""}
                    maxLength={500}
                    onChange={(event) => setNotes({ ...notes, [row.id]: event.target.value })}
                  />
                </div>
                <Button
                  variant="accent"
                  disabled={busy === row.id}
                  aria-label={`Approve “${row.fact}”`}
                  onClick={() => void decide(row, true)}
                >
                  Approve
                </Button>
                <Button
                  variant="secondary"
                  disabled={busy === row.id}
                  aria-label={`Decline “${row.fact}”`}
                  onClick={() => void decide(row, false)}
                >
                  Decline
                </Button>
              </div>
            ) : (
              <p className="mt-2 text-xs text-slate-muted">
                {status === "approved" ? "Approved" : "Declined"} by {row.share_decided_by ?? "an admin"}
                {row.share_decided_at ? ` ${formatRelative(row.share_decided_at)}` : ""}
                {row.share_note ? ` — “${row.share_note}”` : ""}
              </p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function summary(entry: AuditEntry): string {
  const details = entry.details;
  const parts: string[] = [];
  if (typeof details.facts_added === "number") parts.push(plural(details.facts_added, "fact") + " added");
  if (typeof details.share_requests === "number" && details.share_requests) {
    parts.push(plural(details.share_requests, "share request"));
  }
  if (typeof details.facts_outdated === "number" && details.facts_outdated) {
    parts.push(`${details.facts_outdated} outdated`);
  }
  if (Array.isArray(details.changed) && details.changed.length) parts.push(`changed ${details.changed.join(", ")}`);
  if (typeof details.note === "string" && details.note) parts.push(`“${details.note}”`);
  return parts.join(" · ");
}

export function AuditTab({ groupId }: { groupId?: string }) {
  const { getAccessToken } = useAgentOsToken();
  const [items, setItems] = useState<AuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (offset: number) => {
      setLoading(true);
      try {
        const page = await listAudit(await getAccessToken(), { groupId, offset, limit: 50 });
        setItems((current) => (offset === 0 ? page.items : [...current, ...page.items]));
        setTotal(page.total);
      } catch (reason) {
        setError(formatApiError(reason, "Couldn't load the audit"));
      } finally {
        setLoading(false);
      }
    },
    [getAccessToken, groupId],
  );

  useEffect(() => {
    void load(0);
  }, [load]);

  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-muted">Every request, decision and change to memory, newest first.</p>
      <Notice error={error} />
      <section className="table-shell rounded-xl">
        <ul aria-label="Memory audit">
          {items.map((entry) => (
            <li key={entry.id} className="grid gap-1 border-b border-line/60 px-4 py-2.5 last:border-0 md:grid-cols-[10rem_minmax(0,1fr)_12rem]">
              <p className="mono-cell text-slate-muted">{formatRelative(entry.created_at)}</p>
              <div className="min-w-0">
                <p className="text-sm">
                  <span className="font-medium">{entry.actor_label}</span> {auditLabel(entry.action).toLowerCase()}
                </p>
                {summary(entry) ? <p className="truncate text-xs text-slate-muted">{summary(entry)}</p> : null}
              </div>
              <p className="truncate text-xs text-slate-muted">{groupId ? "" : entry.group_name ?? ""}</p>
            </li>
          ))}
          {!loading && items.length === 0 ? (
            <li className="px-4 py-8 text-center text-sm text-slate-muted">Nothing has happened yet.</li>
          ) : null}
        </ul>
      </section>
      {items.length < total ? (
        <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load(items.length)}>
          {loading ? "Loading…" : "Show more"}
        </Button>
      ) : null}
    </div>
  );
}
