import { useMemo, useState } from "react";

import { Link, useRouter } from "@/i18n/navigation";
import { Badge } from "@/components/ui/Badge";
import { BackLink } from "@/components/ui/BackLink";
import { Button, buttonClassName } from "@/components/ui/Button";
import { FieldError, FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CloneIcon,
  PencilIcon,
  PlusIcon,
  SaveIcon,
  TrashIcon,
} from "@/components/ui/icons";
import { SearchableSelect } from "@/components/ui/SearchableSelect";
import { WingAvatar, statusTone } from "@/components/wings/WingList";
import { formatApiError } from "@/lib/agentos/client";
import type { TeamSummary, TenantUser, ToolDefinition, WorkflowSummary } from "@/lib/api/types";
import {
  createDepartment,
  deleteWing,
  deleteWingDashboard,
  duplicateWing,
  setWingMembers,
  setWingUsers,
  updateWing,
  type DashboardSummary,
  type Department,
  type WingDetail,
  type WingKpi,
  type WingMemberType,
  type WingStatus,
} from "@/lib/api/wings";
import { useAgentOsToken } from "@/lib/auth/token";
import { useSearchParams } from "@/lib/router";
import { cn, formatRelative } from "@/lib/utils";

type Tab = "profile" | "members" | "people" | "dashboards";

const TABS: Array<{ value: Tab; label: string }> = [
  { value: "profile", label: "Profile" },
  { value: "members", label: "Teams & tools" },
  { value: "people", label: "People" },
  { value: "dashboards", label: "Dashboards" },
];

export interface WingCatalog {
  teams: TeamSummary[];
  workflows: WorkflowSummary[];
  tools: ToolDefinition[];
  /** null when the viewer can't manage people (builders). */
  users: TenantUser[] | null;
}

export function WingEditor({
  initial,
  departments: initialDepartments,
  catalog,
  dashboards: initialDashboards,
}: {
  initial: WingDetail;
  departments: Department[];
  catalog: WingCatalog;
  dashboards: DashboardSummary[];
}) {
  const router = useRouter();
  const search = useSearchParams();
  const requested = search.get("tab") as Tab | null;
  const [tab, setTab] = useState<Tab>(
    requested && TABS.some((t) => t.value === requested) ? requested : "profile",
  );
  const [wing, setWing] = useState(initial);
  const [departments, setDepartments] = useState(initialDepartments);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { getAccessToken } = useAgentOsToken();

  async function onDuplicate() {
    setBusy(true);
    setError(null);
    try {
      const copy = await duplicateWing(await getAccessToken(), wing.id);
      router.push(`/admin/wings/${copy.id}`);
    } catch (reason) {
      setError(formatApiError(reason, "Failed to duplicate wing"));
      setBusy(false);
    }
  }

  async function onDelete() {
    if (!window.confirm(`Delete “${wing.name}”? Its dashboards and user access go with it.`)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await deleteWing(await getAccessToken(), wing.id);
      router.push("/admin/wings");
    } catch (reason) {
      setError(formatApiError(reason, "Failed to delete wing"));
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <BackLink href="/admin/wings" label="Back to wings" />
          <WingAvatar wing={wing} size="lg" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate font-display text-2xl font-semibold tracking-tight">
                {wing.name}
              </h1>
              <Badge dot tone={statusTone(wing.status)}>
                {wing.status}
              </Badge>
            </div>
            <p className="mono-cell text-slate-muted">
              {wing.slug}
              {wing.department ? ` · ${wing.department.name}` : ""}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <Link
            href={`/admin/schedules?wing=${encodeURIComponent(wing.id)}`}
            className={buttonClassName({ variant: "secondary", size: "sm" })}
          >
            Schedules
          </Link>
          <Button
            variant="secondary"
            size="sm"
            icon={<CloneIcon />}
            disabled={busy}
            onClick={() => void onDuplicate()}
          >
            Duplicate
          </Button>
          <Button
            variant="danger"
            size="sm"
            icon={<TrashIcon />}
            disabled={busy}
            onClick={() => void onDelete()}
          >
            Delete
          </Button>
        </div>
      </header>
      {error ? <p className="text-sm text-rose">{error}</p> : null}

      <nav className="flex gap-1 border-b border-line" role="tablist" aria-label="Wing sections">
        {TABS.filter((item) => item.value !== "people" || catalog.users !== null).map((item) => (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={tab === item.value}
            onClick={() => setTab(item.value)}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition",
              tab === item.value
                ? "border-teal text-ink"
                : "border-transparent text-slate-muted hover:text-ink",
            )}
          >
            {item.label}
            {item.value === "members" ? ` (${wing.members.length})` : null}
            {item.value === "people" ? ` (${wing.userIds.length})` : null}
            {item.value === "dashboards" ? ` (${initialDashboards.length})` : null}
          </button>
        ))}
      </nav>

      {tab === "profile" ? (
        <ProfileForm
          wing={wing}
          departments={departments}
          onDepartmentAdded={(department) =>
            setDepartments((current) =>
              current.some((d) => d.id === department.id)
                ? current
                : [...current, department].sort((a, b) => a.name.localeCompare(b.name)),
            )
          }
          onSaved={setWing}
        />
      ) : null}
      {tab === "members" ? <MembersForm wing={wing} catalog={catalog} onSaved={setWing} /> : null}
      {tab === "people" && catalog.users ? (
        <PeopleForm wing={wing} users={catalog.users} onSaved={setWing} />
      ) : null}
      {tab === "dashboards" ? (
        <DashboardsPanel wingId={wing.id} initial={initialDashboards} />
      ) : null}
    </div>
  );
}

/* ---- profile ---------------------------------------------------------------- */

function ProfileForm({
  wing,
  departments,
  onDepartmentAdded,
  onSaved,
}: {
  wing: WingDetail;
  departments: Department[];
  onDepartmentAdded: (department: Department) => void;
  onSaved: (wing: WingDetail) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [name, setName] = useState(wing.name);
  const [designation, setDesignation] = useState(wing.designation);
  const [intro, setIntro] = useState(wing.intro);
  const [departmentId, setDepartmentId] = useState(wing.department?.id ?? "");
  const [category, setCategory] = useState(wing.category ?? "");
  const [avatarUrl, setAvatarUrl] = useState(wing.avatarUrl ?? "");
  const [status, setStatus] = useState<WingStatus>(wing.status);
  const [kpis, setKpis] = useState<WingKpi[]>(wing.kpis);
  const [newDepartment, setNewDepartment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function addDepartment() {
    const value = newDepartment.trim();
    if (!value) return;
    setError(null);
    try {
      const department = await createDepartment(await getAccessToken(), value);
      onDepartmentAdded(department);
      setDepartmentId(department.id);
      setNewDepartment("");
    } catch (reason) {
      setError(formatApiError(reason, "Failed to add department"));
    }
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await updateWing(await getAccessToken(), wing.id, {
        name: name.trim(),
        designation,
        intro,
        departmentId: departmentId || null,
        category: category.trim() || null,
        avatarUrl: avatarUrl.trim() || null,
        status,
        kpis: kpis.filter((kpi) => kpi.name.trim() && kpi.description.trim()),
      });
      onSaved(next);
      setSaved(true);
    } catch (reason) {
      setError(formatApiError(reason, "Failed to save wing"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="grid gap-4 lg:grid-cols-[1fr_320px]" onSubmit={(event) => void save(event)}>
      <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
        <div>
          <Label htmlFor="wing-name">Name</Label>
          <Input
            id="wing-name"
            required
            maxLength={255}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="wing-designation" hint="What this role is responsible for">
            Designation
          </Label>
          <Textarea
            id="wing-designation"
            maxLength={2000}
            value={designation}
            onChange={(event) => setDesignation(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="wing-intro" hint="Shown to people who hold this wing">
            Introduction
          </Label>
          <Textarea
            id="wing-intro"
            maxLength={4000}
            className="min-h-28"
            value={intro}
            onChange={(event) => setIntro(event.target.value)}
          />
        </div>
        <KpiEditor kpis={kpis} onChange={setKpis} />
      </section>

      <aside className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
        <div>
          <Label htmlFor="wing-status">Status</Label>
          <Select
            id="wing-status"
            value={status}
            onChange={(event) => setStatus(event.target.value as WingStatus)}
          >
            <option value="draft">Draft</option>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </Select>
          <FieldHint>Only active wings show in people&apos;s workspace.</FieldHint>
        </div>
        <div>
          <Label htmlFor="wing-department">Department</Label>
          <Select
            id="wing-department"
            value={departmentId}
            onChange={(event) => setDepartmentId(event.target.value)}
          >
            <option value="">None</option>
            {departments.map((department) => (
              <option key={department.id} value={department.id}>
                {department.name}
              </option>
            ))}
          </Select>
          <div className="mt-1.5 flex gap-1.5">
            <Input
              aria-label="New department"
              placeholder="New department"
              maxLength={120}
              value={newDepartment}
              onChange={(event) => setNewDepartment(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void addDepartment();
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!newDepartment.trim()}
              onClick={() => void addDepartment()}
            >
              Add
            </Button>
          </div>
        </div>
        <div>
          <Label htmlFor="wing-category">Category</Label>
          <Input
            id="wing-category"
            maxLength={100}
            value={category}
            onChange={(event) => setCategory(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="wing-avatar" hint="https:// only">
            Avatar URL
          </Label>
          <Input
            id="wing-avatar"
            type="url"
            pattern="https://.*"
            maxLength={1000}
            value={avatarUrl}
            onChange={(event) => setAvatarUrl(event.target.value)}
          />
        </div>
        <FieldError message={error ?? undefined} />
        <div className="flex items-center justify-end gap-2 pt-1">
          {saved ? <span className="text-xs text-teal">Saved</span> : null}
          <Button type="submit" variant="accent" icon={<SaveIcon />} disabled={busy || !name.trim()}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      </aside>
    </form>
  );
}

function KpiEditor({ kpis, onChange }: { kpis: WingKpi[]; onChange: (kpis: WingKpi[]) => void }) {
  function patch(index: number, field: keyof WingKpi, value: string) {
    onChange(kpis.map((kpi, i) => (i === index ? { ...kpi, [field]: value } : kpi)));
  }
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <span className="th-label">KPIs</span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          icon={<PlusIcon />}
          disabled={kpis.length >= 20}
          onClick={() => onChange([...kpis, { name: "", description: "", criteria: "" }])}
        >
          Add KPI
        </Button>
      </div>
      {kpis.length === 0 ? (
        <p className="text-xs text-slate-muted">
          How success is measured for this role, for example “Calls answered within 30 s”.
        </p>
      ) : (
        <ul className="space-y-2">
          {kpis.map((kpi, index) => (
            <li key={index} className="grid gap-1.5 rounded-lg border border-line p-2 md:grid-cols-[1fr_1.4fr_1fr_auto]">
              <Input
                aria-label="KPI name"
                placeholder="Name"
                maxLength={120}
                value={kpi.name}
                onChange={(event) => patch(index, "name", event.target.value)}
              />
              <Input
                aria-label="KPI description"
                placeholder="Description"
                maxLength={1000}
                value={kpi.description}
                onChange={(event) => patch(index, "description", event.target.value)}
              />
              <Input
                aria-label="KPI criteria"
                placeholder="Target, e.g. ≥ 95%"
                maxLength={500}
                value={kpi.criteria}
                onChange={(event) => patch(index, "criteria", event.target.value)}
              />
              <Button
                type="button"
                size="icon"
                variant="danger"
                aria-label="Remove KPI"
                onClick={() => onChange(kpis.filter((_, i) => i !== index))}
              >
                <TrashIcon />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ---- members ------------------------------------------------------------------ */

interface MemberRow {
  targetType: WingMemberType;
  configId: string;
  name: string;
  slug: string;
  runnable: boolean;
}

const TYPE_LABEL: Record<WingMemberType, string> = {
  team: "Team",
  workflow: "Flow",
  tool: "Tool",
};

function MembersForm({
  wing,
  catalog,
  onSaved,
}: {
  wing: WingDetail;
  catalog: WingCatalog;
  onSaved: (wing: WingDetail) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [rows, setRows] = useState<MemberRow[]>(() =>
    [...wing.members]
      .sort((a, b) => a.position - b.position)
      .map((m) => ({
        targetType: m.targetType,
        configId: m.configId,
        name: m.name,
        slug: m.slug,
        runnable: m.published,
      })),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const options = useMemo(() => {
    const taken = new Set(rows.map((r) => `${r.targetType}:${r.configId}`));
    const pick = (type: WingMemberType, items: Array<{ id: string; name: string; slug: string; runnable: boolean }>) =>
      items
        .filter((item) => !taken.has(`${type}:${item.id}`))
        .map((item) => ({
          value: item.id,
          label: item.runnable ? item.name : `${item.name} (not published)`,
        }));
    return {
      team: pick(
        "team",
        catalog.teams.map((t) => ({ id: t.id, name: t.name, slug: t.slug, runnable: t.status === "published" })),
      ),
      workflow: pick(
        "workflow",
        catalog.workflows.map((w) => ({
          id: w.id,
          name: w.name,
          slug: w.slug,
          runnable: w.status === "published",
        })),
      ),
      tool: pick(
        "tool",
        catalog.tools.map((t) => ({ id: t.id, name: t.name, slug: t.slug, runnable: t.active })),
      ),
    };
  }, [catalog, rows]);

  function add(type: WingMemberType, id: string) {
    if (!id) return;
    const source =
      type === "team"
        ? catalog.teams.find((t) => t.id === id)
        : type === "workflow"
          ? catalog.workflows.find((w) => w.id === id)
          : catalog.tools.find((t) => t.id === id);
    if (!source) return;
    const runnable =
      type === "tool" ? (source as ToolDefinition).active : (source as TeamSummary).status === "published";
    setRows((current) => [
      ...current,
      { targetType: type, configId: id, name: source.name, slug: source.slug, runnable },
    ]);
    setSaved(false);
  }

  function move(index: number, delta: number) {
    setRows((current) => {
      const next = [...current];
      const target = index + delta;
      if (target < 0 || target >= next.length) return current;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setSaved(false);
  }

  async function save() {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await setWingMembers(
        await getAccessToken(),
        wing.id,
        rows.map((r) => ({ targetType: r.targetType, configId: r.configId })),
      );
      onSaved(next);
      setSaved(true);
    } catch (reason) {
      setError(formatApiError(reason, "Failed to save members"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-4 rounded-xl border border-line bg-raised/40 p-4">
      <p className="text-sm text-slate-muted">
        What people in this wing can use. Teams and workflows show in their workspace and can be
        run through the Wing API; tools can be called by dashboards and API clients.
      </p>
      <div className="grid gap-3 md:grid-cols-3">
        {(["team", "workflow", "tool"] as const).map((type) => (
          <div key={type}>
            <Label>{`Add ${TYPE_LABEL[type].toLowerCase()}`}</Label>
            <SearchableSelect
              value=""
              onChange={(value) => add(type, value)}
              options={options[type]}
              placeholder={`Choose a ${TYPE_LABEL[type].toLowerCase()}…`}
              emptyMessage={`No more ${TYPE_LABEL[type].toLowerCase()}s`}
            />
          </div>
        ))}
      </div>

      {rows.length === 0 ? (
        <p className="rounded-md border border-dashed border-line px-3 py-6 text-center text-sm text-slate-muted">
          No members yet.
        </p>
      ) : (
        <ol className="divide-y divide-line/60 rounded-lg border border-line">
          {rows.map((row, index) => (
            <li key={`${row.targetType}:${row.configId}`} className="flex items-center gap-3 px-3 py-2">
              <Badge tone="info">{TYPE_LABEL[row.targetType]}</Badge>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{row.name}</p>
                <p className="mono-cell truncate text-slate-muted">{row.slug}</p>
              </div>
              {!row.runnable ? (
                <Badge tone="warning">{row.targetType === "tool" ? "inactive" : "draft"}</Badge>
              ) : null}
              <div className="flex items-center gap-0.5">
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={`Move ${row.name} up`}
                  disabled={index === 0}
                  onClick={() => move(index, -1)}
                >
                  <ArrowUpIcon />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={`Move ${row.name} down`}
                  disabled={index === rows.length - 1}
                  onClick={() => move(index, 1)}
                >
                  <ArrowDownIcon />
                </Button>
                <Button
                  type="button"
                  size="icon"
                  variant="danger"
                  aria-label={`Remove ${row.name}`}
                  onClick={() => {
                    setRows((current) => current.filter((_, i) => i !== index));
                    setSaved(false);
                  }}
                >
                  <TrashIcon />
                </Button>
              </div>
            </li>
          ))}
        </ol>
      )}
      <FieldError message={error ?? undefined} />
      <div className="flex items-center justify-end gap-2">
        {saved ? <span className="text-xs text-teal">Saved</span> : null}
        <Button variant="accent" icon={<SaveIcon />} disabled={busy} onClick={() => void save()}>
          {busy ? "Saving…" : "Save members"}
        </Button>
      </div>
    </section>
  );
}

/* ---- people ------------------------------------------------------------------- */

function PeopleForm({
  wing,
  users,
  onSaved,
}: {
  wing: WingDetail;
  users: TenantUser[];
  onSaved: (wing: WingDetail) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [granted, setGranted] = useState<Set<string>>(() => new Set(wing.userIds));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const available = useMemo(
    () => users.filter((user) => !granted.has(user.userId)),
    [granted, users],
  );
  const withAccess = useMemo(
    () => users.filter((user) => granted.has(user.userId)),
    [granted, users],
  );

  function change(userIds: string[], add: boolean) {
    setGranted((current) => {
      const next = new Set(current);
      for (const id of userIds) {
        if (add) next.add(id);
        else next.delete(id);
      }
      return next;
    });
    setSaved(false);
  }

  async function save() {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await setWingUsers(await getAccessToken(), wing.id, [...granted]);
      onSaved(next);
      setSaved(true);
    } catch (reason) {
      setError(formatApiError(reason, "Failed to save people"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
      <p className="text-sm text-slate-muted">
        People with access see this wing in their workspace while it is active. Admins and builders
        can open every wing.
      </p>
      {users.length === 0 ? (
        <p className="text-sm text-slate-muted">
          No users yet. Add them under <Link href="/admin/users" className="text-teal underline">Users</Link>.
        </p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          <PeopleList
            title="Available users"
            people={available}
            action="Add"
            onMove={(ids) => change(ids, true)}
          />
          <PeopleList
            title="Users with access"
            people={withAccess}
            action="Revoke"
            onMove={(ids) => change(ids, false)}
          />
        </div>
      )}
      <FieldError message={error ?? undefined} />
      <div className="flex items-center justify-end gap-2">
        {saved ? (
          <span role="status" className="text-xs text-teal">
            Saved
          </span>
        ) : null}
        <Button variant="accent" icon={<SaveIcon />} disabled={busy} onClick={() => void save()}>
          {busy ? "Saving…" : "Save people"}
        </Button>
      </div>
    </section>
  );
}

function PeopleList({
  title,
  people,
  action,
  onMove,
}: {
  title: string;
  people: TenantUser[];
  action: "Add" | "Revoke";
  onMove: (userIds: string[]) => void;
}) {
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return people.filter(
      (user) =>
        !needle ||
        `${user.displayName} ${user.email ?? ""} ${user.designation} ${user.departmentName ?? ""}`
          .toLowerCase()
          .includes(needle),
    );
  }, [people, q]);
  const pickedHere = visible.filter((user) => picked.has(user.userId));
  const allPicked = visible.length > 0 && pickedHere.length === visible.length;
  const listId = title.toLowerCase().replace(/\s+/g, "-");

  function move(ids: string[]) {
    onMove(ids);
    setPicked((current) => {
      const next = new Set(current);
      for (const id of ids) next.delete(id);
      return next;
    });
  }

  return (
    <div className="flex min-w-0 flex-col rounded-lg border border-line">
      <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
        <h3 className="text-sm font-semibold">
          {title} <span className="mono-cell text-slate-muted">({people.length})</span>
        </h3>
        <Button
          size="sm"
          variant={action === "Add" ? "accent" : "secondary"}
          disabled={pickedHere.length === 0}
          onClick={() => move(pickedHere.map((user) => user.userId))}
        >
          {action} {pickedHere.length > 0 ? pickedHere.length : ""}
        </Button>
      </div>
      <div className="space-y-2 px-3 py-2">
        <Input
          value={q}
          aria-label={`Search ${title.toLowerCase()}`}
          placeholder="Search…"
          onChange={(event) => setQ(event.target.value)}
        />
        <label className="flex items-center gap-2 text-xs text-slate-muted">
          <input
            type="checkbox"
            className="size-3.5 accent-[var(--color-teal)]"
            checked={allPicked}
            disabled={visible.length === 0}
            onChange={() =>
              setPicked((current) => {
                const next = new Set(current);
                for (const user of visible) {
                  if (allPicked) next.delete(user.userId);
                  else next.add(user.userId);
                }
                return next;
              })
            }
          />
          Select all
        </label>
      </div>
      <ul
        aria-label={title}
        id={listId}
        className="max-h-[360px] flex-1 divide-y divide-line/60 overflow-y-auto border-t border-line"
      >
        {visible.map((user) => (
          <li key={user.userId} className="flex items-center gap-2 px-3 py-1.5 hover:bg-mist/70">
            <input
              type="checkbox"
              aria-label={`Select ${user.displayName}`}
              className="size-3.5 accent-[var(--color-teal)]"
              checked={picked.has(user.userId)}
              onChange={() =>
                setPicked((current) => {
                  const next = new Set(current);
                  if (next.has(user.userId)) next.delete(user.userId);
                  else next.add(user.userId);
                  return next;
                })
              }
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{user.displayName}</span>
              <span className="mono-cell block truncate text-slate-muted">
                {[user.email ?? user.userId, user.departmentName].filter(Boolean).join(" · ")}
              </span>
            </span>
            {!user.isActive ? <Badge tone="warning">disabled</Badge> : null}
            <Button
              size="icon"
              variant="ghost"
              aria-label={`${action} ${user.displayName}`}
              title={action}
              onClick={() => move([user.userId])}
            >
              {action === "Add" ? "+" : "×"}
            </Button>
          </li>
        ))}
        {visible.length === 0 ? (
          <li className="px-3 py-4 text-center text-xs text-slate-muted">
            {people.length === 0 ? "Nobody here" : "No one matches"}
          </li>
        ) : null}
      </ul>
    </div>
  );
}

/* ---- dashboards ------------------------------------------------------------- */

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function DashboardsPanel({ wingId, initial }: { wingId: string; initial: DashboardSummary[] }) {
  const { getAccessToken } = useAgentOsToken();
  const [rows, setRows] = useState(initial);
  const [error, setError] = useState<string | null>(null);

  async function remove(row: DashboardSummary) {
    if (!window.confirm(`Delete the dashboard “${row.name}” and all its versions?`)) return;
    setError(null);
    try {
      await deleteWingDashboard(await getAccessToken(), wingId, row.id);
      setRows((current) => current.filter((item) => item.id !== row.id));
    } catch (reason) {
      setError(formatApiError(reason, "Failed to delete dashboard"));
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-2xl text-sm text-slate-muted">
          Custom pages in HTML and JavaScript. For React, load{" "}
          <code className="mono-cell">/vendor/react.js</code>, served by Atlas. They run in a sandbox and
          reach Atlas only through <code className="mono-cell">window.atlas</code>, limited to the
          teams, workflows, agents and tools you allow. Every save is kept as a version.
        </p>
        <Link
          href={`/admin/wings/${wingId}/dashboards/new`}
          className={buttonClassName({ variant: "accent", size: "sm" })}
        >
          <PlusIcon />
          New dashboard
        </Link>
      </div>
      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {rows.length === 0 ? (
        <p className="rounded-md border border-dashed border-line px-3 py-6 text-center text-sm text-slate-muted">
          No dashboards yet.
        </p>
      ) : (
        <ul className="divide-y divide-line/60 rounded-lg border border-line">
          {rows.map((row) => (
            <li key={row.id} className="flex items-center gap-3 px-3 py-2">
              <Link
                href={`/admin/wings/${wingId}/dashboards/${row.id}`}
                className="min-w-0 flex-1"
              >
                <p className="truncate text-sm font-medium">{row.name}</p>
                <p className="mono-cell truncate text-slate-muted">
                  v{row.version} · {formatBytes(row.sizeBytes)} · {row.updatedBy} ·{" "}
                  {formatRelative(row.updatedAt)}
                </p>
              </Link>
              <Link
                href={`/admin/wings/${wingId}/dashboards/${row.id}`}
                className={buttonClassName({ variant: "ghost", size: "icon" })}
                aria-label={`Edit ${row.name}`}
                title="Edit"
              >
                <PencilIcon />
              </Link>
              <Button
                size="icon"
                variant="danger"
                aria-label={`Delete ${row.name}`}
                title="Delete"
                onClick={() => void remove(row)}
              >
                <TrashIcon />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export { formatBytes };
