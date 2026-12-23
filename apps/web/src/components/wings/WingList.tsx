import { useEffect, useRef, useState } from "react";

import { Link, useRouter } from "@/i18n/navigation";
import { AdminFormDialog } from "@/components/ui/AdminFormDialog";
import { Badge } from "@/components/ui/Badge";
import { Button, buttonClassName } from "@/components/ui/Button";
import { FieldError, Input, Label, Select } from "@/components/ui/Field";
import { CloneIcon, PencilIcon, PlusIcon, TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  createWing,
  deleteWing,
  duplicateWing,
  listWings,
  type Department,
  type WingList as WingListData,
  type WingStatus,
  type WingSummary,
} from "@/lib/api/wings";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

type StatusFilter = WingStatus | "all";

const STATUS_TABS: Array<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "draft", label: "Draft" },
  { value: "inactive", label: "Inactive" },
];

export function statusTone(status: WingStatus): "success" | "warning" | "neutral" {
  return status === "active" ? "success" : status === "draft" ? "warning" : "neutral";
}

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
}

export function WingList({
  initial,
  departments,
}: {
  initial: WingListData;
  departments: Department[];
}) {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [data, setData] = useState(initial);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [departmentId, setDepartmentId] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [creating, setCreating] = useState(false);
  const skipFirst = useRef(true);

  useEffect(() => {
    if (skipFirst.current) {
      skipFirst.current = false;
      return;
    }
    let cancelled = false;
    const handle = window.setTimeout(() => {
      setLoading(true);
      void (async () => {
        try {
          const next = await listWings(await getAccessToken(), {
            q,
            status,
            departmentId: departmentId || undefined,
          });
          if (!cancelled) {
            setData(next);
            setError(null);
          }
        } catch (reason) {
          if (!cancelled) setError(formatApiError(reason, "Failed to load wings"));
        } finally {
          if (!cancelled) setLoading(false);
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [departmentId, getAccessToken, q, status]);

  function markBusy(id: string, busy: boolean) {
    setBusyIds((current) => {
      const next = new Set(current);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function onDuplicate(wing: WingSummary) {
    markBusy(wing.id, true);
    setError(null);
    try {
      const copy = await duplicateWing(await getAccessToken(), wing.id);
      router.push(`/admin/wings/${copy.id}`);
    } catch (reason) {
      setError(formatApiError(reason, "Failed to duplicate wing"));
      markBusy(wing.id, false);
    }
  }

  async function onDelete(wing: WingSummary) {
    if (
      !window.confirm(
        `Delete “${wing.name}”? Its dashboards and user access go with it. Teams, workflows and tools stay.`,
      )
    ) {
      return;
    }
    markBusy(wing.id, true);
    setError(null);
    try {
      await deleteWing(await getAccessToken(), wing.id);
      setData((prev) => ({
        counts: {
          ...prev.counts,
          [wing.status]: Math.max(0, (prev.counts[wing.status] ?? 1) - 1),
        },
        items: prev.items.filter((item) => item.id !== wing.id),
      }));
    } catch (reason) {
      setError(formatApiError(reason, "Failed to delete wing"));
    } finally {
      markBusy(wing.id, false);
    }
  }

  const total = Object.values(data.counts).reduce((sum, n) => sum + n, 0);

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Wings</h1>
          <p className="mt-0.5 text-sm text-slate-muted">
            A wing is a business role. It groups the teams, workflows and tools that role uses,
            the people who hold it, and its custom dashboards.
          </p>
        </div>
        <Button variant="accent" icon={<PlusIcon />} onClick={() => setCreating(true)}>
          Create
        </Button>
      </header>
      {error ? <p className="text-sm text-rose">{error}</p> : null}

      <section className="table-shell rounded-xl">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <Input
            value={q}
            placeholder="Search wings…"
            className="min-w-[220px] flex-1"
            onChange={(event) => setQ(event.target.value)}
          />
          <div className="flex flex-wrap gap-1" role="tablist" aria-label="Status">
            {STATUS_TABS.map((tab) => {
              const count = tab.value === "all" ? total : (data.counts[tab.value] ?? 0);
              return (
                <button
                  key={tab.value}
                  type="button"
                  role="tab"
                  aria-selected={status === tab.value}
                  onClick={() => setStatus(tab.value)}
                  className={cn(
                    "rounded-md border px-2.5 py-1.5 text-xs font-medium transition",
                    status === tab.value
                      ? "border-teal bg-teal/10 text-teal"
                      : "border-line text-slate-muted hover:text-ink",
                  )}
                >
                  {tab.label} <span className="mono-cell">{count}</span>
                </button>
              );
            })}
          </div>
          {departments.length > 0 ? (
            <Select
              aria-label="Department"
              value={departmentId}
              onChange={(event) => setDepartmentId(event.target.value)}
              className="w-auto"
            >
              <option value="">All departments</option>
              {departments.map((department) => (
                <option key={department.id} value={department.id}>
                  {department.name}
                </option>
              ))}
            </Select>
          ) : null}
          {loading ? <span className="text-xs text-slate-muted">Loading…</span> : null}
        </div>

        <div className="hidden items-center gap-3 border-b border-line px-4 py-2 md:flex">
          <div className="grid min-w-0 flex-1 grid-cols-[1.6fr_0.8fr_0.6fr_0.7fr_0.6fr] gap-3">
            <span className="th-label">Name</span>
            <span className="th-label">Department</span>
            <span className="th-label">Status</span>
            <span className="th-label">Members · Users</span>
            <span className="th-label text-right">Updated</span>
          </div>
          <span className="th-label w-auto shrink-0 text-right">Actions</span>
        </div>

        {data.items.length === 0 ? (
          <div className="px-4 py-10 text-center text-sm text-slate-muted">
            {total === 0
              ? "No wings yet. Create one for each business role, for example Sales Lead or Support Agent."
              : "No wings match these filters."}
          </div>
        ) : (
          <ul>
            {data.items.map((wing) => (
              <li key={wing.id} className="border-b border-line/60 last:border-0">
                <div className="flex items-center gap-3 px-4 py-2.5 transition hover:bg-mist/70">
                  <Link
                    href={`/admin/wings/${wing.id}`}
                    className="grid min-w-0 flex-1 items-center gap-3 md:grid-cols-[1.6fr_0.8fr_0.6fr_0.7fr_0.6fr]"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <WingAvatar wing={wing} />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{wing.name}</p>
                        <p className="mono-cell truncate text-slate-muted">
                          {wing.designation || wing.slug}
                        </p>
                      </div>
                    </div>
                    <p className="truncate text-sm text-ink-soft">
                      {wing.department?.name ?? "—"}
                    </p>
                    <div>
                      <Badge dot tone={statusTone(wing.status)}>
                        {wing.status}
                      </Badge>
                    </div>
                    <p className="mono-cell text-slate-muted">
                      {wing.memberCount} · {wing.userCount}
                    </p>
                    <p className="mono-cell text-right text-slate-muted">
                      {formatRelative(wing.updatedAt)}
                    </p>
                  </Link>
                  <div className="flex shrink-0 items-center justify-end gap-0.5">
                    <Link
                      href={`/admin/wings/${wing.id}`}
                      className={buttonClassName({ variant: "ghost", size: "icon" })}
                      aria-label={`Edit ${wing.name}`}
                      title="Edit"
                    >
                      <PencilIcon />
                    </Link>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Duplicate ${wing.name}`}
                      title="Duplicate"
                      disabled={busyIds.has(wing.id)}
                      onClick={() => void onDuplicate(wing)}
                    >
                      <CloneIcon />
                    </Button>
                    <Button
                      size="icon"
                      variant="danger"
                      aria-label={`Delete ${wing.name}`}
                      title="Delete"
                      disabled={busyIds.has(wing.id)}
                      onClick={() => void onDelete(wing)}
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

      {creating ? (
        <CreateWingDialog
          departments={departments}
          onClose={() => setCreating(false)}
          onCreated={(id) => router.push(`/admin/wings/${id}`)}
        />
      ) : null}
    </div>
  );
}

export function WingAvatar({
  wing,
  size = "sm",
}: {
  wing: { name: string; avatarUrl: string | null };
  size?: "sm" | "lg";
}) {
  const box = size === "lg" ? "size-12 text-lg" : "size-8 text-xs";
  if (wing.avatarUrl) {
    return (
      <img
        src={wing.avatarUrl}
        alt=""
        referrerPolicy="no-referrer"
        className={cn(box, "shrink-0 rounded-lg object-cover")}
      />
    );
  }
  const initials =
    wing.name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((word) => word[0]?.toUpperCase())
      .join("") || "W";
  return (
    <span
      aria-hidden
      className={cn(
        box,
        "inline-flex shrink-0 items-center justify-center rounded-lg bg-teal/12 font-semibold text-teal",
      )}
    >
      {initials}
    </span>
  );
}

function CreateWingDialog({
  departments,
  onClose,
  onCreated,
}: {
  departments: Department[];
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [departmentId, setDepartmentId] = useState("");
  const [designation, setDesignation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const effectiveSlug = slugEdited ? slug : slugify(name);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim() || !effectiveSlug) return;
    setBusy(true);
    setError(null);
    try {
      const wing = await createWing(await getAccessToken(), {
        slug: effectiveSlug,
        name: name.trim(),
        designation: designation.trim(),
        intro: "",
        departmentId: departmentId || null,
        category: null,
        avatarUrl: null,
        status: "draft",
        kpis: [],
      });
      onCreated(wing.id);
    } catch (reason) {
      setError(formatApiError(reason, "Failed to create wing"));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog
      title="New wing"
      subtitle="Name the business role. You can add teams, people and dashboards next."
      titleId="new-wing-title"
      onClose={onClose}
      showCloseButton
    >
      <form className="mt-4 space-y-3" onSubmit={(event) => void submit(event)}>
        <div>
          <Label htmlFor="wing-name">Name</Label>
          <Input
            id="wing-name"
            autoFocus
            required
            maxLength={255}
            value={name}
            placeholder="Sales Lead"
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="wing-slug" hint="Used in API paths">
            Slug
          </Label>
          <Input
            id="wing-slug"
            required
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            maxLength={100}
            value={effectiveSlug}
            onChange={(event) => {
              setSlugEdited(true);
              setSlug(event.target.value);
            }}
          />
        </div>
        <div>
          <Label htmlFor="wing-designation">Designation</Label>
          <Input
            id="wing-designation"
            maxLength={2000}
            value={designation}
            placeholder="Owns pipeline from first call to signed deal"
            onChange={(event) => setDesignation(event.target.value)}
          />
        </div>
        {departments.length > 0 ? (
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
          </div>
        ) : null}
        <FieldError message={error ?? undefined} />
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="accent" disabled={busy || !name.trim() || !effectiveSlug}>
            {busy ? "Creating…" : "Create"}
          </Button>
        </div>
      </form>
    </AdminFormDialog>
  );
}
