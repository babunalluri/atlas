import { Link } from "@/i18n/navigation";
import { useMemo, useState } from "react";

import { AdminFormDialog } from "@/components/ui/AdminFormDialog";
import { Badge } from "@/components/ui/Badge";
import { Button, buttonClassName } from "@/components/ui/Button";
import { FieldHint, Input, Select } from "@/components/ui/Field";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SendIcon,
  TrashIcon,
} from "@/components/ui/icons";
import { DeleteUserDialog } from "@/components/users/DeleteUserDialog";
import { EditUserForm } from "@/components/users/EditUserForm";
import { formatApiError } from "@/lib/agentos/client";
import {
  deleteTenantUser,
  getUsersSummary,
  resendTenantUserInvite,
  sendTenantUserPasswordReset,
  type SignInLink,
  updateTenantUser,
  type UsersSummary,
} from "@/lib/api/admin";
import {
  isProtectedAdminRole,
  ROLE_OPTIONS,
  roleBadge,
  type TenantUser,
} from "@/lib/api/types";
import type { ServiceAccount } from "@/lib/api/api-keys";
import type { Department } from "@/lib/api/wings";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

export type Kind = "all" | "people" | "service";
type StatusFilter = "all" | "active" | "pending" | "disabled";
type SortKey = "name" | "email" | "created";

const PAGE_SIZE = 25;

/** One row of the list: a person, or a service account (acts only through its key). */
type Row =
  | {
      kind: "person";
      id: string;
      name: string;
      email: string;
      created: string;
      user: TenantUser;
    }
  | {
      kind: "service";
      id: string;
      name: string;
      email: string;
      created: string;
      account: ServiceAccount;
    };

function serviceStatus(account: ServiceAccount): "active" | "disabled" {
  return account.isActive ? "active" : "disabled";
}

const STATUS_TONE = {
  active: "success",
  pending: "warning",
  disabled: "danger",
  revoked: "danger",
  expired: "warning",
} as const;

export function UserList({
  initialUsers,
  initialSummary,
  departments = [],
  serviceAccounts = [],
  meId = null,
  initialKind = "all",
}: {
  initialUsers: TenantUser[];
  initialSummary?: UsersSummary | null;
  departments?: Department[];
  serviceAccounts?: ServiceAccount[];
  meId?: string | null;
  /** Start on one type: people or service accounts. */
  initialKind?: Kind;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [users, setUsers] = useState(initialUsers);
  const [summary, setSummary] = useState<UsersSummary | null>(
    initialSummary ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [link, setLink] = useState<{
    who: string;
    link: SignInLink;
    kind: "invite" | "reset";
  } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<Kind>(initialKind);
  const [status, setStatus] = useState<StatusFilter>("all");
  const [department, setDepartment] = useState("all");
  const [role, setRole] = useState("all");
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({
    key: "name",
    dir: 1,
  });
  const [page, setPage] = useState(1);
  const [editingUser, setEditingUser] = useState<TenantUser | null>(null);
  const [removingUser, setRemovingUser] = useState<TenantUser | null>(null);

  const rows = useMemo<Row[]>(() => {
    const people: Row[] = users.map((user) => ({
      kind: "person",
      id: user.id,
      name: user.displayName,
      email: user.email ?? "",
      created: user.createdAt,
      user,
    }));
    const services: Row[] = serviceAccounts.map((account) => ({
      kind: "service",
      id: account.id,
      name: account.name,
      email: account.handle,
      created: account.createdAt,
      account,
    }));
    return [...people, ...services];
  }, [serviceAccounts, users]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const kept = rows.filter((row) => {
      if (kind === "people" && row.kind !== "person") return false;
      if (kind === "service" && row.kind !== "service") return false;
      if (row.kind === "person") {
        const user = row.user;
        if (status !== "all" && user.status !== status) return false;
        if (
          department !== "all" &&
          (user.departmentId ?? "none") !== department
        )
          return false;
        if (role !== "all" && user.role !== role) return false;
      } else {
        const account = row.account;
        if (status === "pending") return false;
        if (status !== "all" && serviceStatus(account) !== status) return false;
        if (department !== "all" && (account.departmentId ?? "none") !== department)
          return false;
        if (role !== "all" && account.role !== role) return false;
      }
      if (!needle) return true;
      return `${row.name} ${row.email}`.toLowerCase().includes(needle);
    });
    const value = (row: Row) =>
      sort.key === "name"
        ? row.name.toLowerCase()
        : sort.key === "email"
          ? row.email.toLowerCase()
          : row.created;
    return kept.sort((a, b) =>
      value(a) < value(b) ? -sort.dir : value(a) > value(b) ? sort.dir : 0,
    );
  }, [department, kind, q, role, rows, sort, status]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * PAGE_SIZE;
  const pageItems = filtered.slice(start, start + PAGE_SIZE);
  const end = Math.min(filtered.length, start + PAGE_SIZE);

  function resetPage<T>(setter: (value: T) => void) {
    return (value: T) => {
      setter(value);
      setPage(1);
    };
  }

  function sortBy(key: SortKey) {
    setSort((current) => ({
      key,
      dir: current.key === key ? (-current.dir as 1 | -1) : 1,
    }));
  }

  async function refreshSummary(token: string) {
    try {
      setSummary(await getUsersSummary(token));
    } catch {
      // counters are a nicety; the list is what matters
    }
  }

  function replace(updated: TenantUser) {
    setUsers((prev) =>
      prev.map((item) => (item.id === updated.id ? updated : item)),
    );
  }

  async function run(user: TenantUser, action: () => Promise<void>) {
    setBusyId(user.id);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (reason) {
      setError(formatApiError(reason, "That didn't work"));
    } finally {
      setBusyId(null);
    }
  }

  function sendLink(user: TenantUser) {
    const invite = user.status === "pending";
    void run(user, async () => {
      const token = await getAccessToken();
      const made = invite
        ? await resendTenantUserInvite(token, user.id)
        : await sendTenantUserPasswordReset(token, user.id);
      setLink({
        who: user.displayName,
        link: made,
        kind: invite ? "invite" : "reset",
      });
    });
  }

  function toggleActive(user: TenantUser) {
    void run(user, async () => {
      const token = await getAccessToken();
      const updated = await updateTenantUser(token, user.id, {
        isActive: !user.isActive,
      });
      replace(updated);
      setNotice(
        updated.isActive
          ? `${user.displayName} can sign in again`
          : `${user.displayName} is disabled`,
      );
    });
  }

  async function confirmRemove() {
    const user = removingUser;
    if (!user) return;
    await run(user, async () => {
      const token = await getAccessToken();
      await deleteTenantUser(token, user.id);
      setUsers((prev) => prev.filter((item) => item.id !== user.id));
      setRemovingUser(null);
      setNotice(`${user.displayName} was removed from this workspace`);
      await refreshSummary(token);
    });
  }

  const counters: Array<[string, number | undefined]> = [
    ["Total users", summary?.total],
    ["Admins", summary?.admins],
    ["Everyone else", summary?.regular],
    ["Joined in 7 days", summary?.recent],
    ["Departments", summary?.departments],
    ["Service accounts", summary?.serviceAccounts],
  ];

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">
            Users
          </h1>
          <p className="mt-0.5 max-w-2xl text-sm text-slate-muted">
            People in this workspace, their role, department and the wings they
            hold. Service accounts have no sign-in; they act only through their
            API keys.
          </p>
        </div>
        <Link
          href="/admin/users/new"
          className={buttonClassName({ variant: "accent" })}
        >
          <PlusIcon />
          Create user
        </Link>
      </header>

      <dl
        className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6"
        aria-label="User counts"
      >
        {counters.map(([label, value]) => (
          <div
            key={label}
            className="rounded-xl border border-line bg-raised/40 px-3 py-2"
          >
            <dt className="th-label">{label}</dt>
            <dd className="mt-0.5 font-display text-xl font-semibold">
              {value ?? "–"}
            </dd>
          </div>
        ))}
      </dl>

      {error ? (
        <p
          role="alert"
          className="rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose"
        >
          {error}
        </p>
      ) : null}
      {notice ? (
        <p
          role="status"
          className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm"
        >
          {notice}
        </p>
      ) : null}
      {link ? <LinkNotice {...link} onClose={() => setLink(null)} /> : null}

      <section className="table-shell rounded-xl">
        <div className="space-y-3 border-b border-line px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={q}
              aria-label="Search users"
              placeholder="Search by name or email…"
              className="min-w-[220px] flex-1"
              onChange={(event) => resetPage(setQ)(event.target.value)}
            />
            <div className="w-44">
              <Select
                aria-label="Type"
                value={kind}
                onChange={(event) =>
                  resetPage(setKind)(event.target.value as Kind)
                }
              >
                <option value="all">Everyone</option>
                <option value="people">People</option>
                <option value="service">Service accounts</option>
              </Select>
            </div>
            <div className="w-44">
              <Select
                aria-label="Department"
                value={department}
                onChange={(event) =>
                  resetPage(setDepartment)(event.target.value)
                }
              >
                <option value="all">All departments</option>
                <option value="none">No department</option>
                {departments.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </Select>
            </div>
            <div className="w-44">
              <Select
                aria-label="Role"
                value={role}
                onChange={(event) => resetPage(setRole)(event.target.value)}
              >
                <option value="all">All roles</option>
                {ROLE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </div>
            <div className="w-44">
              <Select
                aria-label="Status"
                value={status}
                onChange={(event) =>
                  resetPage(setStatus)(event.target.value as StatusFilter)
                }
              >
                <option value="all">Any status</option>
                <option value="active">Active</option>
                <option value="pending">Pending</option>
                <option value="disabled">Disabled</option>
              </Select>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-muted">
            <p>
              {filtered.length === 0
                ? "No users match"
                : `Showing ${start + 1}–${end} of ${filtered.length}`}
            </p>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                icon={<ChevronLeftIcon />}
                disabled={safePage <= 1}
                onClick={() => setPage((current) => Math.max(1, current - 1))}
              >
                Previous
              </Button>
              <span className="mono-cell">
                {safePage} / {totalPages}
              </span>
              <Button
                size="sm"
                variant="secondary"
                icon={<ChevronRightIcon />}
                disabled={safePage >= totalPages}
                onClick={() =>
                  setPage((current) => Math.min(totalPages, current + 1))
                }
              >
                Next
              </Button>
            </div>
          </div>
        </div>

        <div className="hidden items-center gap-3 border-b border-line px-4 py-2 md:flex">
          <div className="grid min-w-0 flex-1 grid-cols-[1.3fr_1.2fr_0.6fr_0.8fr_0.6fr_0.6fr] gap-3">
            <SortHeader
              label="Name"
              active={sort.key === "name"}
              dir={sort.dir}
              onClick={() => sortBy("name")}
            />
            <SortHeader
              label="Email"
              active={sort.key === "email"}
              dir={sort.dir}
              onClick={() => sortBy("email")}
            />
            <span className="th-label">Role</span>
            <span className="th-label">Department</span>
            <span className="th-label">Status</span>
            <SortHeader
              label="Created"
              active={sort.key === "created"}
              dir={sort.dir}
              onClick={() => sortBy("created")}
            />
          </div>
          <span className="th-label w-[132px] shrink-0 text-right">
            Actions
          </span>
        </div>
        <ul aria-label="Users">
          {pageItems.map((row) =>
            row.kind === "person" ? (
              <PersonRow
                key={`p-${row.id}`}
                user={row.user}
                isSelf={row.user.userId === meId}
                busy={busyId === row.id}
                onEdit={() => setEditingUser(row.user)}
                onLink={() => sendLink(row.user)}
                onToggle={() => toggleActive(row.user)}
                onRemove={() => setRemovingUser(row.user)}
              />
            ) : (
              <ServiceRow key={`s-${row.id}`} account={row.account} />
            ),
          )}
          {filtered.length === 0 ? (
            <li className="px-4 py-10 text-center text-sm text-slate-muted">
              {rows.length === 0
                ? "No users yet. Create one above."
                : "No users match these filters."}
            </li>
          ) : null}
        </ul>
      </section>

      {editingUser ? (
        <AdminFormDialog
          title="Edit user"
          subtitle={`Update ${editingUser.displayName} in this workspace. Leave the password blank to keep it.`}
          titleId="edit-user-title"
          onClose={() => setEditingUser(null)}
        >
          <EditUserForm
            user={editingUser}
            departments={departments}
            isSelf={editingUser.userId === meId}
            takenEmails={users
              .filter((item) => item.id !== editingUser.id)
              .map((item) => item.email)
              .filter((email): email is string => Boolean(email))}
            onCancel={() => setEditingUser(null)}
            onSubmit={async (values) => {
              const token = await getAccessToken();
              const updated = await updateTenantUser(token, editingUser.id, {
                displayName: values.displayName,
                email: values.email,
                ...(editingUser.userId === meId ? {} : { role: values.role }),
                departmentId: values.departmentId,
                designation: values.designation,
                password: values.password,
                passwordConfirm: values.passwordConfirm,
              });
              replace(updated);
              setEditingUser(null);
              setNotice(`Saved ${updated.displayName}`);
              await refreshSummary(token);
            }}
          />
        </AdminFormDialog>
      ) : null}

      {removingUser ? (
        <DeleteUserDialog
          user={removingUser}
          busy={busyId === removingUser.id}
          onClose={() => setRemovingUser(null)}
          onConfirm={() => void confirmRemove()}
        />
      ) : null}
    </div>
  );
}

function SortHeader({
  label,
  active,
  dir,
  onClick,
}: {
  label: string;
  active: boolean;
  dir: 1 | -1;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Sort by ${label.toLowerCase()}`}
      className={cn("th-label text-left hover:text-ink", active && "text-ink")}
    >
      {label}
      {active ? (dir === 1 ? " ↑" : " ↓") : ""}
    </button>
  );
}

function PersonRow({
  user,
  isSelf,
  busy,
  onEdit,
  onLink,
  onToggle,
  onRemove,
}: {
  user: TenantUser;
  isSelf: boolean;
  busy: boolean;
  onEdit: () => void;
  onLink: () => void;
  onToggle: () => void;
  onRemove: () => void;
}) {
  const badge = roleBadge(user.role);
  const protectedAdmin = isProtectedAdminRole(user.role);
  const canLink =
    user.isActive && !protectedAdmin && !user.userId.startsWith("pending:");
  return (
    <li className="border-b border-line/60 last:border-0">
      <div className="flex items-center gap-3 px-4 py-2.5 transition hover:bg-mist/70">
        <Link
          href={`/admin/users/${user.id}`}
          className="grid min-w-0 flex-1 items-center gap-3 md:grid-cols-[1.3fr_1.2fr_0.6fr_0.8fr_0.6fr_0.6fr]"
        >
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">
              {user.displayName}
              {isSelf ? (
                <span className="ml-1 text-xs text-slate-muted">(you)</span>
              ) : null}
            </p>
            <p className="truncate text-xs text-slate-muted">
              {user.designation || "—"}
            </p>
          </div>
          <p className="mono-cell truncate text-slate-muted">
            {user.email || user.userId}
          </p>
          <div>
            <Badge tone={badge.tone}>{badge.label}</Badge>
          </div>
          <p className="truncate text-sm text-slate-muted">
            {user.departmentName ?? "—"}
          </p>
          <div>
            <Badge tone={STATUS_TONE[user.status]}>{user.status}</Badge>
          </div>
          <p
            className="mono-cell text-slate-muted"
            title={new Date(user.createdAt).toLocaleString()}
          >
            {formatRelative(user.createdAt)}
          </p>
        </Link>
        <div className="flex w-[132px] shrink-0 items-center justify-end gap-0.5">
          <Button
            size="icon"
            variant="ghost"
            aria-label={`Edit ${user.displayName}`}
            title="Quick edit"
            onClick={onEdit}
          >
            <PencilIcon />
          </Button>
          {canLink ? (
            <Button
              size="icon"
              variant="ghost"
              aria-label={
                user.status === "pending"
                  ? `Resend invitation to ${user.displayName}`
                  : `Send password reset to ${user.displayName}`
              }
              title={
                user.status === "pending"
                  ? "Resend invitation email"
                  : "Send password reset email"
              }
              disabled={busy}
              onClick={onLink}
            >
              <SendIcon />
            </Button>
          ) : null}
          {!isSelf && !protectedAdmin ? (
            <Button
              size="icon"
              variant="ghost"
              aria-label={`${user.isActive ? "Disable" : "Enable"} ${user.displayName}`}
              title={user.isActive ? "Disable user" : "Enable user"}
              disabled={busy}
              onClick={onToggle}
            >
              {user.isActive ? <PauseIcon /> : <PlayIcon />}
            </Button>
          ) : null}
          {!isSelf && !protectedAdmin ? (
            <Button
              size="icon"
              variant="danger"
              aria-label={`Remove ${user.displayName}`}
              title="Remove from workspace"
              disabled={busy}
              onClick={onRemove}
            >
              <TrashIcon />
            </Button>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function ServiceRow({ account }: { account: ServiceAccount }) {
  const state = serviceStatus(account);
  const badge = roleBadge(account.role);
  return (
    <li className="border-b border-line/60 last:border-0">
      <div className="flex items-center gap-3 px-4 py-2.5 transition hover:bg-mist/70">
        <Link
          href={`/admin/service-accounts/${account.id}`}
          className="grid min-w-0 flex-1 items-center gap-3 md:grid-cols-[1.3fr_1.2fr_0.6fr_0.8fr_0.6fr_0.6fr]"
        >
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">
              {account.name}
              <span className="ml-1.5 text-xs text-slate-muted">Service account</span>
            </p>
            <p className="truncate text-xs text-slate-muted">
              {account.activeKeys} active {account.activeKeys === 1 ? "key" : "keys"}
              {account.purpose ? ` · ${account.purpose}` : ""}
            </p>
          </div>
          <p className="mono-cell truncate text-slate-muted">{account.handle}</p>
          <div>
            <Badge tone={badge.tone}>{badge.label}</Badge>
          </div>
          <p className="truncate text-sm text-slate-muted">{account.departmentName ?? "—"}</p>
          <div>
            <Badge tone={STATUS_TONE[state]}>{state}</Badge>
          </div>
          <p className="mono-cell text-slate-muted">{formatRelative(account.createdAt)}</p>
        </Link>
        <span className="w-[132px] shrink-0" />
      </div>
    </li>
  );
}

export function LinkNotice({
  who,
  link,
  kind,
  onClose,
}: {
  who: string;
  link: SignInLink;
  kind: "invite" | "reset";
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const what = kind === "invite" ? "invitation" : "password reset link";
  return (
    <div
      role="status"
      className="space-y-1.5 rounded-md border border-teal/30 bg-teal/10 px-3 py-2 text-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <p>
          {link.emailed
            ? `We emailed ${who} a new ${what}. You can also share it yourself:`
            : `Email isn't set up, so share this ${what} with ${who} yourself:`}
        </p>
        <Button size="sm" variant="ghost" onClick={onClose} aria-label="Close">
          ×
        </Button>
      </div>
      <div className="flex items-center gap-2">
        <Input
          readOnly
          value={link.url}
          aria-label="Sign-in link"
          className="font-mono text-xs"
        />
        <Button
          variant="secondary"
          size="sm"
          onClick={() =>
            void navigator.clipboard.writeText(link.url).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <FieldHint>It works once. Sending a new one cancels this one.</FieldHint>
    </div>
  );
}
