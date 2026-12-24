import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "use-intl";

import { BackLink } from "@/components/ui/BackLink";
import { Link, useRouter } from "@/i18n/navigation";
import { Badge } from "@/components/ui/Badge";
import { Button, buttonClassName } from "@/components/ui/Button";
import { EditorActions } from "@/components/ui/EditorActions";
import { FieldError, FieldHint, Input, Label, Select } from "@/components/ui/Field";
import {
  TimezoneSelect,
  browserTimezone,
} from "@/components/ui/TimezoneSelect";
import { PlusIcon, RefreshIcon, SaveIcon, TrashIcon } from "@/components/ui/icons";
import {
  createTenantUser,
  deleteTenantUser,
  type KeptAbout,
  resendTenantUserInvite,
  sendTenantUserPasswordReset,
  type SignInLink,
  syncTenantUserIdentity,
  updateTenantUser,
  type UserWingAccess,
} from "@/lib/api/admin";
import {
  isProtectedAdminRole,
  ROLE_OPTIONS,
  roleBadge,
  type TeamSummary,
  type TenantUser,
  type TenantUserInput,
  type WorkflowSummary,
} from "@/lib/api/types";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatApiError } from "@/lib/agentos/client";
import {
  EMAIL_ALREADY_IN_USE,
  isTakenEmail,
} from "@/lib/validation/email";
import { formatRelative } from "@/lib/utils";
import type { Department, WingSummary } from "@/lib/api/wings";
import { KeptAboutSection, WingAccessTable } from "@/components/users/UserAccess";
import { cn } from "@/lib/utils";
import { UserVaultSection } from "@/components/vault/UserVaultSection";
import { DeleteUserDialog } from "@/components/users/DeleteUserDialog";
import { passwordError } from "@/components/users/SetPasswordForm";

function inviteStorageKey(membershipId: string): string {
  return `atlas:sign-in-link:${membershipId}`;
}

export function UserEditor({
  initial,
  workflows,
  teams,
  wings = [],
  mode,
  defaultDisplayName = "",
  takenEmails = [],
  departments = [],
  wingAccess = null,
  kept = null,
  meId = null,
}: {
  initial?: TenantUser;
  workflows: WorkflowSummary[];
  teams: TeamSummary[];
  wings?: WingSummary[];
  mode: "create" | "edit";
  defaultDisplayName?: string;
  takenEmails?: string[];
  departments?: Department[];
  /** Edit: every wing with what it gives and whether they hold it. */
  wingAccess?: UserWingAccess[] | null;
  /** Edit: counts of what is kept only for them. */
  kept?: KeptAbout | null;
  /** The signed-in admin's user id (nobody changes their own role or removes themselves). */
  meId?: string | null;
}) {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const tCommon = useTranslations("common");
  const [form, setForm] = useState<TenantUserInput>(() =>
    initial
      ? {
          userId: initial.userId,
          displayName: initial.displayName,
          email: initial.email ?? "",
          phone: initial.phone ?? "",
          role: initial.role,
          isActive: initial.isActive,
          timezone: initial.timezone || browserTimezone(),
          departmentId: initial.departmentId,
          designation: initial.designation,
          workflowIds: initial.workflowIds,
          teamIds: initial.teamIds,
          wingIds: initial.wingIds,
        }
      : {
          displayName: defaultDisplayName,
          email: "",
          phone: "",
          role: "end_user",
          isActive: true,
          timezone: browserTimezone(),
          departmentId: null,
          designation: "",
          workflowIds: [],
          teamIds: [],
          wingIds: [],
        },
  );
  const [busy, setBusy] = useState<"save" | "delete" | "sync" | "link" | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [bannerTone, setBannerTone] = useState<"error" | "success">("success");
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [link, setLink] = useState<SignInLink | null>(null);
  const [accountType, setAccountType] = useState<"human" | "service">("human");
  const [initialAccess, setInitialAccess] = useState<"invite" | "password">("invite");
  const isSelf = mode === "edit" && Boolean(initial) && initial?.userId === meId;
  const [copied, setCopied] = useState(false);
  const needsIdentitySync =
    mode === "edit" &&
    Boolean(initial?.email) &&
    (Boolean(initial?.invitePending) ||
      !form.userId ||
      form.userId.startsWith("pending:") ||
      form.userId.startsWith("invite:"));

  const publishedWorkflows = useMemo(
    () => workflows.filter((workflow) => workflow.status === "published"),
    [workflows],
  );
  const publishedTeams = useMemo(
    () => teams.filter((team) => team.status === "published"),
    [teams],
  );

  function toggleWorkflow(workflowId: string) {
    setForm((current) => ({
      ...current,
      workflowIds: current.workflowIds.includes(workflowId)
        ? current.workflowIds.filter((id) => id !== workflowId)
        : [...current.workflowIds, workflowId],
    }));
  }

  function toggleTeam(teamId: string) {
    setForm((current) => ({
      ...current,
      teamIds: current.teamIds.includes(teamId)
        ? current.teamIds.filter((id) => id !== teamId)
        : [...current.teamIds, teamId],
    }));
  }

  function toggleWing(wingId: string) {
    setForm((current) => {
      const ids = current.wingIds ?? [];
      return {
        ...current,
        wingIds: ids.includes(wingId) ? ids.filter((id) => id !== wingId) : [...ids, wingId],
      };
    });
  }

  // A link made while creating this user (kept in this tab only, never in the URL).
  useEffect(() => {
    if (mode !== "edit" || !initial) return;
    const key = inviteStorageKey(initial.id);
    const stored = window.sessionStorage.getItem(key);
    if (!stored) return;
    window.sessionStorage.removeItem(key);
    try {
      setLink(JSON.parse(stored) as SignInLink);
    } catch {
      // ignore
    }
  }, [initial, mode]);

  async function makeSignInLink() {
    if (!initial || mode !== "edit") return;
    setBusy("link");
    setBanner(null);
    setCopied(false);
    try {
      const token = await getAccessToken();
      setLink(
        initial.status === "pending"
          ? await resendTenantUserInvite(token, initial.id)
          : await sendTenantUserPasswordReset(token, initial.id),
      );
    } catch (reason) {
      showError(formatApiError(reason, "Could not create a sign-in link"));
    } finally {
      setBusy(null);
    }
  }

  async function copyLink() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  function showError(message: string) {
    setBannerTone("error");
    setBanner(message);
  }

  function showSuccess(message: string) {
    setBannerTone("success");
    setBanner(message);
  }

  async function save() {
    if (!form.displayName.trim()) {
      showError("Display name is required");
      return;
    }
    if (mode === "create" && !form.email.trim()) {
      showError("Email is required");
      return;
    }
    const nextEmail = form.email.trim();
    const currentEmail = (initial?.email ?? "").trim();
    if (
      nextEmail &&
      (mode === "create" || nextEmail.toLowerCase() !== currentEmail.toLowerCase()) &&
      isTakenEmail(nextEmail, takenEmails)
    ) {
      showError(EMAIL_ALREADY_IN_USE);
      return;
    }
    if (mode === "create" && initialAccess === "password" && !password) {
      showError("Enter a password, or send an invitation instead");
      return;
    }
    if (password || passwordConfirm) {
      const mismatch = passwordError(password, passwordConfirm);
      if (mismatch) {
        showError(mismatch);
        return;
      }
    }
    setBusy("save");
    setBanner(null);
    try {
      const token = await getAccessToken();
      if (mode === "create") {
        const created = await createTenantUser(token, {
          ...form,
          email: nextEmail,
          ...(initialAccess === "password" ? { password, passwordConfirm } : {}),
        });
        if (created.signInUrl) {
          window.sessionStorage.setItem(
            inviteStorageKey(created.id),
            JSON.stringify({ url: created.signInUrl, expiresAt: "", emailed: false }),
          );
        }
        router.push(`/admin/users/${created.id}`);
        return;
      }
      if (!initial) return;
      const updated = await updateTenantUser(token, initial.id, {
        displayName: form.displayName,
        email: nextEmail || "",
        phone: form.phone?.trim() || "",
        ...(isSelf ? {} : { role: form.role, isActive: form.isActive }),
        timezone: form.timezone,
        departmentId: form.departmentId ?? null,
        designation: form.designation ?? "",
        workflowIds: form.workflowIds,
        teamIds: form.teamIds,
        wingIds: form.wingIds,
        ...(password
          ? { password, passwordConfirm }
          : {}),
      });
      setForm({
        userId: updated.userId,
        displayName: updated.displayName,
        email: updated.email ?? "",
        phone: updated.phone ?? "",
        role: updated.role,
        isActive: updated.isActive,
        timezone: updated.timezone || "UTC",
        departmentId: updated.departmentId,
        designation: updated.designation,
        workflowIds: updated.workflowIds,
        teamIds: updated.teamIds,
        wingIds: updated.wingIds,
      });
      setPassword("");
      setPasswordConfirm("");
      showSuccess("Saved");
      router.refresh();
    } catch (reason) {
      showError(formatApiError(reason, "Save failed"));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!initial || mode !== "edit") return;
    if (isProtectedAdminRole(initial.role)) {
      showError("Admin users cannot be deleted");
      setConfirmDelete(false);
      return;
    }
    setBusy("delete");
    setBanner(null);
    try {
      await deleteTenantUser(await getAccessToken(), initial.id);
      router.push("/admin/users");
    } catch (reason) {
      showError(formatApiError(reason, "Delete failed"));
      setBusy(null);
    }
  }

  async function syncIdentity() {
    if (!initial || mode !== "edit") return;
    setBusy("sync");
    setBanner(null);
    try {
      const updated = await syncTenantUserIdentity(
        await getAccessToken(),
        initial.id,
      );
      setForm({
        userId: updated.userId,
        displayName: updated.displayName,
        email: updated.email ?? "",
        phone: updated.phone ?? "",
        role: updated.role,
        isActive: updated.isActive,
        timezone: updated.timezone || "UTC",
        departmentId: updated.departmentId,
        designation: updated.designation,
        workflowIds: updated.workflowIds,
        teamIds: updated.teamIds,
        wingIds: updated.wingIds,
      });
      showSuccess(
        updated.temporaryPassword
          ? `Synced. Temporary password: ${updated.temporaryPassword}`
          : updated.invitePending || updated.userId.startsWith("pending:")
            ? "Pending membership ready — have them sign in with their organization account"
            : "Identity sync recorded",
      );
      router.refresh();
    } catch (reason) {
      showError(formatApiError(reason, "Sync failed"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-slate-muted">
            <Link href="/admin/users" className="hover:text-ink">
              Users
            </Link>
            <span className="mx-1.5">/</span>
            {mode === "create" ? "New" : form.displayName || "User"}
          </p>
          <div className="flex min-w-0 items-center gap-1.5">
            <BackLink href="/admin/users" label="Back to users" />
            <h1 className="min-w-0 truncate py-0.5 font-display text-2xl font-semibold leading-snug tracking-tight">
              {mode === "create"
                ? "New user"
                : form.displayName || "Untitled user"}
            </h1>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-muted">
            {mode === "edit" && initial ? (
              <>
                <Badge
                  tone={
                    initial.status === "active"
                      ? "success"
                      : initial.status === "pending"
                        ? "warning"
                        : "danger"
                  }
                >
                  {initial.status}
                </Badge>
                <Badge tone={roleBadge(form.role).tone}>{roleBadge(form.role).label}</Badge>
                <span>
                  {[initial.email, initial.designation, initial.departmentName]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                {initial.invitePending || needsIdentitySync ? (
                  <Badge tone="warning">not synced</Badge>
                ) : null}
                <span>{formatRelative(initial.updatedAt)}</span>
              </>
            ) : (
              <span>
                Invite them by email so they choose their own password, or set one now so the
                account works at once.
              </span>
            )}
          </div>
        </div>
        <EditorActions>
          {mode === "edit" && form.userId && !form.userId.startsWith("invite:") ? (
            <>
              <Link
                href={`/admin/notifications?userId=${encodeURIComponent(form.userId)}`}
                className={buttonClassName({ variant: "secondary", size: "sm" })}
              >
                Notify
              </Link>
              <Link
                href={`/admin/billing?userId=${encodeURIComponent(form.userId)}`}
                className={buttonClassName({ variant: "secondary", size: "sm" })}
              >
                Grant credits
              </Link>
            </>
          ) : null}
          {mode === "edit" &&
          initial &&
          initial.isActive &&
          !needsIdentitySync &&
          !isProtectedAdminRole(initial.role) ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void makeSignInLink()}
              disabled={busy !== null}
              title="A one-time link to set a password, emailed when email is set up. Earlier links stop working."
            >
              {busy === "link"
                ? "Sending…"
                : initial.status === "pending"
                  ? "Resend invitation"
                  : "Send password reset"}
            </Button>
          ) : null}
          {mode === "edit" && needsIdentitySync ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshIcon />}
              onClick={() => void syncIdentity()}
              disabled={busy !== null}
            >
              {busy === "sync" ? "Syncing…" : "Sync to sign-in"}
            </Button>
          ) : null}
          {isSelf ? null : mode === "edit" && initial && isProtectedAdminRole(initial.role) ? (
            <span title="Admin users cannot be deleted">
              <Button
                variant="secondary"
                size="sm"
                icon={<TrashIcon />}
                disabled
                title="Admin users cannot be deleted"
                aria-label="Admin users cannot be deleted"
              >
                Remove
              </Button>
            </span>
          ) : mode === "edit" ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<TrashIcon />}
              onClick={() => setConfirmDelete(true)}
              disabled={busy !== null}
            >
              {busy === "delete" ? "Removing…" : "Remove"}
            </Button>
          ) : null}
          <Button
            variant="accent"
            size="sm"
            icon={mode === "create" ? <PlusIcon /> : <SaveIcon />}
            onClick={() => void save()}
            disabled={busy !== null || (mode === "create" && accountType === "service")}
          >
            {busy === "save"
              ? tCommon("saving")
              : mode === "create"
                ? "Create"
                : tCommon("save")}
          </Button>
        </EditorActions>
      </header>

      {link ? (
        <div
          role="status"
          className="space-y-1.5 rounded-md border border-teal/30 bg-teal/10 px-3 py-2 text-sm"
        >
          <p>
            {link.emailed
              ? "We emailed them a one-time sign-in link. You can also share it yourself:"
              : "Share this one-time link with them so they can set a password:"}
          </p>
          <div className="flex items-center gap-2">
            <Input readOnly value={link.url} aria-label="Sign-in link" className="font-mono text-xs" />
            <Button variant="secondary" size="sm" onClick={() => void copyLink()}>
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <FieldHint>
            It works once{link.expiresAt ? `, until ${new Date(link.expiresAt).toLocaleString()}` : ""}.
            Making a new link cancels this one.
          </FieldHint>
        </div>
      ) : null}

      {banner ? (
        <p
          role={bannerTone === "error" ? "alert" : "status"}
          className={
            bannerTone === "error"
              ? "rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose"
              : "rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm"
          }
        >
          {banner}
        </p>
      ) : null}

      {mode === "create" ? (
        <ChoiceCards
          legend="Account type"
          value={accountType}
          onChange={setAccountType}
          options={[
            { value: "human", label: "Human user", hint: "Signs in. Invited by email." },
            {
              value: "service",
              label: "Service account",
              hint: "No sign-in. Acts only through its key, which keeps working after people leave.",
            },
          ]}
        />
      ) : null}

      {mode === "create" && accountType === "service" ? (
        <section className="rounded-xl border border-line bg-raised/40 p-3 text-sm">
          <p>
            Service accounts are made with their key, which is shown once. Disabling the account
            stops its key.
          </p>
          <Link
            href="/admin/service-accounts/new"
            className={cn(buttonClassName({ variant: "accent", size: "sm" }), "mt-2")}
          >
            Create a service account
          </Link>
        </section>
      ) : null}

      {mode === "create" && accountType === "service" ? null : (
      <>
      <section className="rounded-xl border border-line bg-raised/40 p-3">
        <div className="grid gap-2.5 sm:grid-cols-2">
          {mode === "edit" ? (
            <div className="sm:col-span-2">
              <Label htmlFor="user-id" hint="Sign-in account id">
                Account ID
              </Label>
              <Input
                id="user-id"
                value={form.userId ?? ""}
                disabled
                placeholder="pending…"
              />
            </div>
          ) : null}
          <div>
            <Label htmlFor="display-name">Display name</Label>
            <Input
              id="display-name"
              value={form.displayName}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  displayName: event.target.value,
                }))
              }
            />
          </div>
          <div>
            <Label htmlFor="email">
              Email
            </Label>
            <Input
              id="email"
              type="email"
              value={form.email ?? ""}
              disabled={mode === "edit" && Boolean(initial?.invitePending)}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  email: event.target.value,
                }))
              }
            />
            {bannerTone === "error" &&
            banner &&
            /email/i.test(banner) ? (
              <FieldError message={banner} />
            ) : null}
          </div>
          <div>
            <Label htmlFor="department">Department</Label>
            <Select
              id="department"
              value={form.departmentId ?? ""}
              onChange={(event) =>
                setForm((current) => ({ ...current, departmentId: event.target.value || null }))
              }
            >
              <option value="">No department</option>
              {departments.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </Select>
            {departments.length === 0 ? (
              <FieldHint>
                Departments are shared with wings. Add them on a wing&apos;s profile.
              </FieldHint>
            ) : null}
          </div>
          <div>
            <Label htmlFor="designation">Designation</Label>
            <Input
              id="designation"
              value={form.designation ?? ""}
              maxLength={120}
              placeholder="e.g. Software Engineer, Product Manager"
              onChange={(event) =>
                setForm((current) => ({ ...current, designation: event.target.value }))
              }
            />
          </div>
          {mode === "create" ? (
            <div className="sm:col-span-2">
              <ChoiceCards
                legend="Initial access"
                value={initialAccess}
                onChange={setInitialAccess}
                options={[
                  {
                    value: "invite",
                    label: "Send invitation email",
                    hint: "They choose their own password. You also get the link to share.",
                  },
                  {
                    value: "password",
                    label: "Set password now",
                    hint: "The account is active at once.",
                  },
                ]}
              />
            </div>
          ) : null}
          {(mode === "create" && initialAccess === "password") ||
          (mode === "edit" && !needsIdentitySync) ? (
            <div className="grid grid-cols-2 gap-2.5 sm:col-span-2">
              <div className="min-w-0">
                <Label htmlFor="user-password">
                  {mode === "create" ? "Password" : "New password"}
                </Label>
                <Input
                  id="user-password"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
                <FieldHint>
                  {mode === "create"
                    ? "At least 8 characters."
                    : "Password is optional. Leave blank to keep the current password."}
                </FieldHint>
              </div>
              <div className="min-w-0">
                <Label htmlFor="user-password-confirm">Confirm password</Label>
                <Input
                  id="user-password-confirm"
                  type="password"
                  autoComplete="new-password"
                  value={passwordConfirm}
                  onChange={(event) => setPasswordConfirm(event.target.value)}
                />
              </div>
            </div>
          ) : null}
          <div>
            <Label htmlFor="phone" hint="Optional">
              Phone
            </Label>
            <Input
              id="phone"
              type="tel"
              value={form.phone ?? ""}
              placeholder="+1 555 0100"
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  phone: event.target.value,
                }))
              }
            />
          </div>
          <div className="md:col-span-2">
            <TimezoneSelect
              id="user-timezone"
              value={form.timezone}
              onChange={(timezone) =>
                setForm((current) => ({ ...current, timezone }))
              }
              hint="Used when this user views Traces"
            />
          </div>
          <div>
            <Label htmlFor="role">Role</Label>
            <Select
              id="role"
              value={form.role}
              disabled={isSelf}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  role: event.target.value as TenantUserInput["role"],
                }))
              }
            >
              {ROLE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
            <FieldHint>
              {isSelf
                ? "You can't change your own role."
                : ROLE_OPTIONS.find((option) => option.value === form.role)?.hint}
            </FieldHint>
          </div>
          <div>
            <Label htmlFor="active">Status</Label>
            <Select
              id="active"
              disabled={isSelf}
              value={form.isActive ? "active" : "inactive"}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  isActive: event.target.value === "active",
                }))
              }
            >
              <option value="active">Active</option>
              <option value="inactive">Disabled</option>
            </Select>
          </div>
        </div>
      </section>

      {mode === "edit" && form.userId && !form.userId.startsWith("invite:") ? (
        <UserVaultSection userId={form.userId} />
      ) : mode === "edit" ? (
        <section className="rounded-xl border border-line bg-raised/40 p-3">
          <h2 className="text-sm font-semibold">Secrets & Variables</h2>
          <p className="mt-1 text-xs text-slate-muted">
            Sync this user to a sign-in account first, then you can set their
            personal tool keys here.
          </p>
        </section>
      ) : null}

      <section className="rounded-xl border border-line bg-raised/40 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Assigned flows</h2>
            <p className="text-xs text-slate-muted">
              Published flows this user can open in chat.
            </p>
          </div>
          <Badge tone="info">{form.workflowIds.length} selected</Badge>
        </div>
        <ul className="max-h-72 divide-y divide-line overflow-y-auto rounded-md border border-line">
          {publishedWorkflows.map((workflow) => (
            <li key={workflow.id}>
              <label className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 hover:bg-mist/60">
                <input
                  type="checkbox"
                  className="size-3.5 accent-teal"
                  checked={form.workflowIds.includes(workflow.id)}
                  onChange={() => toggleWorkflow(workflow.id)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">
                    {workflow.name}
                  </span>
                  <span className="mono-cell block truncate text-[11px] text-slate-muted">
                    /{workflow.slug}
                  </span>
                </span>
              </label>
            </li>
          ))}
          {publishedWorkflows.length === 0 ? (
            <li className="px-3 py-4 text-center text-sm text-slate-muted">
              Publish a flow first, then assign it here.
            </li>
          ) : null}
        </ul>
      </section>

      <section className="rounded-xl border border-line bg-raised/40 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Assigned teams</h2>
            <p className="text-xs text-slate-muted">
              Published teams this user can open in chat. Uncheck a team to
              remove access.
            </p>
          </div>
          <Badge tone="info">{form.teamIds.length} selected</Badge>
        </div>
        <ul className="max-h-72 divide-y divide-line overflow-y-auto rounded-md border border-line">
          {publishedTeams.map((team) => (
            <li key={team.id}>
              <label className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 hover:bg-mist/60">
                <input
                  type="checkbox"
                  className="size-3.5 accent-teal"
                  checked={form.teamIds.includes(team.id)}
                  onChange={() => toggleTeam(team.id)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">
                    {team.name}
                  </span>
                  <span className="mono-cell block truncate text-[11px] text-slate-muted">
                    /{team.slug}
                  </span>
                </span>
              </label>
            </li>
          ))}
          {publishedTeams.length === 0 ? (
            <li className="px-3 py-4 text-center text-sm text-slate-muted">
              Publish a team first, then assign it here.
            </li>
          ) : null}
        </ul>
      </section>

      {mode === "edit" && wingAccess ? (
        <WingAccessTable
          rows={wingAccess}
          selected={form.wingIds ?? []}
          onChange={(wingIds) => setForm((current) => ({ ...current, wingIds }))}
        />
      ) : wings.length > 0 ? (
        <section className="rounded-xl border border-line bg-raised/40 p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Wings</h2>
              <p className="text-xs text-slate-muted">
                Business roles this user holds. Active wings show in their workspace.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Badge tone="info">{(form.wingIds ?? []).length} selected</Badge>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  setForm((current) => ({
                    ...current,
                    wingIds:
                      (current.wingIds ?? []).length === wings.length
                        ? []
                        : wings.map((wing) => wing.id),
                  }))
                }
              >
                {(form.wingIds ?? []).length === wings.length ? "Clear all" : "Select all"}
              </Button>
            </div>
          </div>
          <ul className="max-h-72 divide-y divide-line overflow-y-auto rounded-md border border-line">
            {wings.map((wing) => (
              <li key={wing.id}>
                <label className="flex cursor-pointer items-center gap-2.5 px-2.5 py-1.5 hover:bg-mist/60">
                  <input
                    type="checkbox"
                    className="size-3.5 accent-teal"
                    checked={(form.wingIds ?? []).includes(wing.id)}
                    onChange={() => toggleWing(wing.id)}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{wing.name}</span>
                    <span className="mono-cell block truncate text-[11px] text-slate-muted">
                      {wing.designation || wing.slug}
                    </span>
                  </span>
                  {wing.status !== "active" ? <Badge tone="warning">{wing.status}</Badge> : null}
                </label>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {mode === "edit" ? <KeptAboutSection kept={kept} /> : null}
      </>
      )}

      {confirmDelete && initial ? (
        <DeleteUserDialog
          user={{
            displayName: form.displayName || initial.displayName,
            email: form.email || initial.email,
          }}
          busy={busy === "delete"}
          onClose={() => setConfirmDelete(false)}
          onConfirm={() => void remove()}
        />
      ) : null}
    </div>
  );
}

function ChoiceCards<T extends string>({
  legend,
  value,
  options,
  onChange,
}: {
  legend: string;
  value: T;
  options: Array<{ value: T; label: string; hint: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="rounded-xl border border-line bg-raised/40 p-3">
      <legend className="px-1 text-sm font-semibold">{legend}</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => (
          <label
            key={option.value}
            className={cn(
              "flex cursor-pointer gap-2 rounded-lg border px-3 py-2 transition",
              value === option.value ? "border-teal bg-teal/10" : "border-line hover:bg-mist/60",
            )}
          >
            <input
              type="radio"
              name={legend}
              className="mt-1 accent-teal"
              checked={value === option.value}
              onChange={() => onChange(option.value)}
            />
            <span>
              <span className="block text-sm font-medium">{option.label}</span>
              <span className="block text-xs text-slate-muted">{option.hint}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
