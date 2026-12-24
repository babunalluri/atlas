import { useEffect, useState } from "react";

import { AdminFormDialog } from "@/components/ui/AdminFormDialog";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, FieldHint, Input, Label, Select } from "@/components/ui/Field";
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  SaveIcon,
  TrashIcon,
} from "@/components/ui/icons";
import { Switch } from "@/components/ui/Switch";
import { formatApiError } from "@/lib/agentos/client";
import {
  checkInbox,
  createInbox,
  deleteInbox,
  listInboxes,
  listTargets,
  targetKey,
  updateInbox,
  type MailInbox,
  type MailTarget,
} from "@/lib/api/agent-mail";
import type { Organization } from "@/lib/api/organizations";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

const GRID = "md:grid-cols-[1.4fr_1fr_0.6fr_0.7fr_1fr_0.7fr_168px]";
const KIND_LABEL = { team: "Team", workflow: "Flow" } as const;

type Draft = { mode: "create" } | { mode: "edit"; row: MailInbox };
type Notice = { tone: "ok" | "error"; text: string };

function sortRows(rows: MailInbox[]) {
  return [...rows].sort(
    (a, b) => a.orgName.localeCompare(b.orgName) || a.inboxId.localeCompare(b.inboxId),
  );
}

/** Email inboxes on AgentMail that each organization's agents use. */
export function AgentMail({
  initialRows,
  organizations,
}: {
  initialRows: MailInbox[];
  organizations: Organization[];
}) {
  const { getAccessToken } = useAgentOsToken();
  const [rows, setRows] = useState(() => sortRows(initialRows));
  const [q, setQ] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<MailInbox | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [created, setCreated] = useState<MailInbox | null>(null);

  const needle = q.trim().toLowerCase();
  const shown = rows.filter(
    (row) =>
      !needle ||
      row.inboxId.includes(needle) ||
      row.orgName.toLowerCase().includes(needle) ||
      row.orgSlug.includes(needle),
  );

  function put(row: MailInbox) {
    setRows((current) => sortRows([...current.filter((other) => other.id !== row.id), row]));
  }

  async function run(row: MailInbox, work: (token: string) => Promise<void>) {
    setBusyId(row.id);
    setNotice(null);
    try {
      await work(await getAccessToken());
    } catch (reason) {
      setNotice({ tone: "error", text: formatApiError(reason) });
    } finally {
      setBusyId(null);
    }
  }

  async function refresh() {
    setNotice(null);
    try {
      setRows(sortRows(await listInboxes(await getAccessToken())));
    } catch (reason) {
      setNotice({ tone: "error", text: formatApiError(reason) });
    }
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">AgentMail</h1>
          <p className="mt-0.5 max-w-3xl text-sm text-slate-muted">
            Email inboxes on AgentMail, one organization each. The organization&apos;s agents get an
            email tool for the inbox; sending and replying always wait for approval. With a webhook
            secret, mail that arrives is answered by the team or flow you pick.
          </p>
        </div>
        <Button variant="accent" size="sm" icon={<PlusIcon />} onClick={() => setDraft({ mode: "create" })}>
          Add New Inbox
        </Button>
      </header>

      {notice ? (
        <p
          role={notice.tone === "error" ? "alert" : "status"}
          className={cn(
            "rounded-md border px-3 py-1.5 text-sm",
            notice.tone === "error" ? "border-rose/30 bg-rose/10" : "border-teal/30 bg-teal/10",
          )}
        >
          {notice.text}
        </p>
      ) : null}

      {created ? (
        <section aria-label="Connect the webhook" className="rounded-xl border border-teal/30 bg-teal/5 p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium">Connect {created.inboxId} in AgentMail</p>
              <p className="text-xs text-slate-muted">
                Add a webhook for the event <code className="mono-cell">message.received</code> with
                this URL, then save its signing secret (whsec_…) on this inbox.
              </p>
            </div>
            <Button variant="ghost" size="icon" aria-label="Dismiss" onClick={() => setCreated(null)}>
              <CloseIcon />
            </Button>
          </div>
          <CopyRow label="Webhook URL" value={created.webhookUrl} />
        </section>
      ) : null}

      <section className="table-shell rounded-xl">
        <div className="flex gap-2 border-b border-line px-4 py-3">
          <Input
            value={q}
            aria-label="Search inboxes"
            placeholder="Search inbox IDs and organizations…"
            onChange={(event) => setQ(event.target.value)}
          />
          <Button variant="secondary" size="sm" icon={<RefreshIcon />} onClick={() => void refresh()}>
            Refresh
          </Button>
        </div>
        <div className="hidden border-b border-line px-4 py-2 md:block">
          <div className={cn("grid gap-3 th-label", GRID)}>
            <span>Inbox ID</span>
            <span>Organization</span>
            <span>API Key</span>
            <span>Webhook Secret</span>
            <span>Answers with</span>
            <span>Status</span>
            <span className="text-right">Actions</span>
          </div>
        </div>
        {shown.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-slate-muted">
            {rows.length === 0 ? "No inboxes yet." : "Nothing matches."}
          </p>
        ) : (
          <ul aria-label="Inboxes">
            {shown.map((row) => (
              <li key={row.id} className="border-b border-line/60 last:border-0">
                <div className={cn("grid items-center gap-3 px-4 py-2.5", GRID)}>
                  <div className="min-w-0">
                    <p className="mono-cell truncate text-sm font-medium">{row.inboxId}</p>
                    <p className="truncate text-xs text-slate-muted">
                      {row.lastEventAt ? `Last mail ${formatRelative(row.lastEventAt)}` : "No mail yet"}
                    </p>
                    {row.lastError ? (
                      <p className="truncate text-xs text-rose" title={row.lastError}>
                        {row.lastError}
                      </p>
                    ) : null}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm">{row.orgName}</p>
                    <p className="mono-cell truncate text-xs text-slate-muted">{row.orgSlug}</p>
                  </div>
                  <p className="text-sm">Set</p>
                  <p className="text-sm">{row.hasWebhookSecret ? "Set" : <span className="text-slate-muted">—</span>}</p>
                  <p className="truncate text-sm">
                    {row.target ? (
                      <>
                        <span className="text-xs text-slate-muted">{KIND_LABEL[row.target.kind]} · </span>
                        {row.target.name}
                        {row.target.published ? null : (
                          <span className="ml-1 text-xs text-amber">(not published)</span>
                        )}
                      </>
                    ) : (
                      <span className="text-slate-muted">No one</span>
                    )}
                  </p>
                  <div>
                    <Badge dot tone={row.enabled ? "success" : "neutral"}>
                      {row.enabled ? "enabled" : "disabled"}
                    </Badge>
                  </div>
                  <div className="flex justify-end gap-0.5">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Check ${row.inboxId}`}
                      title="Check the key with AgentMail"
                      disabled={busyId === row.id}
                      onClick={() =>
                        void run(row, async (token) => {
                          const result = await checkInbox(token, row);
                          setNotice({ tone: result.ok ? "ok" : "error", text: result.message });
                        })
                      }
                    >
                      <CheckIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Copy webhook URL for ${row.inboxId}`}
                      title="Copy webhook URL"
                      onClick={() =>
                        void navigator.clipboard
                          ?.writeText(row.webhookUrl)
                          .then(() => setNotice({ tone: "ok", text: "Webhook URL copied" }))
                      }
                    >
                      <CopyIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Edit ${row.inboxId}`}
                      title="Edit"
                      onClick={() => setDraft({ mode: "edit", row })}
                    >
                      <PencilIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`${row.enabled ? "Disable" : "Enable"} ${row.inboxId}`}
                      title={row.enabled ? "Disable" : "Enable"}
                      disabled={busyId === row.id}
                      onClick={() =>
                        void run(row, async (token) => {
                          const next = await updateInbox(token, row, {
                            apiKey: "",
                            webhookSecret: "",
                            target: targetKey(row.target),
                            enabled: !row.enabled,
                          });
                          put(next);
                          setNotice({
                            tone: "ok",
                            text: `${row.inboxId} ${next.enabled ? "enabled" : "disabled"}`,
                          });
                        })
                      }
                    >
                      {row.enabled ? <PauseIcon /> : <PlayIcon />}
                    </Button>
                    <Button
                      variant="danger"
                      size="icon"
                      aria-label={`Delete ${row.inboxId}`}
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
        <InboxDialog
          draft={draft}
          organizations={organizations}
          onClose={() => setDraft(null)}
          onSaved={(row, isNew) => {
            put(row);
            setDraft(null);
            setCreated(isNew ? row : null);
            setNotice({ tone: "ok", text: `${row.inboxId} ${isNew ? "added" : "updated"}` });
          }}
        />
      ) : null}
      {deleting ? (
        <DeleteDialog
          row={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setRows((current) => current.filter((row) => row.id !== deleting.id));
            setCreated((current) => (current?.id === deleting.id ? null : current));
            setNotice({ tone: "ok", text: `${deleting.inboxId} deleted` });
            setDeleting(null);
          }}
        />
      ) : null}
    </div>
  );
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2 flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <p className="th-label">{label}</p>
        <p className="mono-cell truncate text-xs" title={value}>
          {value}
        </p>
      </div>
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Copy ${label}`}
        onClick={() => void navigator.clipboard?.writeText(value).then(() => setCopied(true))}
      >
        <CopyIcon />
      </Button>
      {copied ? <span className="text-xs text-teal">Copied</span> : null}
    </div>
  );
}

function inboxProblem(value: string): string | null {
  const text = value.trim();
  if (!text) return "Enter the inbox ID.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return "An inbox ID is its email address.";
  return null;
}

function InboxDialog({
  draft,
  organizations,
  onClose,
  onSaved,
}: {
  draft: Draft;
  organizations: Organization[];
  onClose: () => void;
  onSaved: (row: MailInbox, created: boolean) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const editing = draft.mode === "edit" ? draft.row : null;
  const choices = organizations.filter((org) => org.isActive || org.id === editing?.orgId);
  const [orgId, setOrgId] = useState(editing?.orgId ?? "");
  const [inboxId, setInboxId] = useState(editing?.inboxId ?? "");
  const [apiKey, setApiKey] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [clearSecret, setClearSecret] = useState(false);
  const [target, setTarget] = useState(targetKey(editing?.target ?? null));
  const [enabled, setEnabled] = useState(editing?.enabled ?? true);
  const [targets, setTargets] = useState<MailTarget[] | null>(null);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!orgId) {
      setTargets([]);
      return;
    }
    let live = true;
    setTargets(null);
    void getAccessToken()
      .then((token) => listTargets(token, orgId))
      .then((items) => live && setTargets(items))
      .catch((reason) => {
        if (!live) return;
        setTargets([]);
        setError(formatApiError(reason));
      });
    return () => {
      live = false;
    };
  }, [getAccessToken, orgId]);

  const problems = {
    org: editing || orgId ? null : "Pick an organization.",
    inbox: editing ? null : inboxProblem(inboxId),
    key: editing || apiKey.trim() ? null : "Enter the AgentMail API key.",
    secret:
      webhookSecret.trim() && !clearSecret && !webhookSecret.trim().startsWith("whsec_")
        ? "A webhook secret starts with whsec_."
        : null,
  };
  const invalid = Object.values(problems).some(Boolean);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (invalid) return;
    setBusy(true);
    setError(null);
    const input = {
      orgId,
      inboxId,
      apiKey,
      webhookSecret,
      clearWebhookSecret: clearSecret,
      target,
      enabled,
    };
    try {
      const token = await getAccessToken();
      if (editing) onSaved(await updateInbox(token, editing, input), false);
      else onSaved(await createInbox(token, input), true);
    } catch (reason) {
      setError(formatApiError(reason));
      setBusy(false);
    }
  }

  const chosen = targets?.find((item) => targetKey(item) === target);

  return (
    <AdminFormDialog
      title={editing ? `Edit ${editing.inboxId}` : "Add New Inbox"}
      subtitle={
        editing
          ? `${editing.orgName}. Leave the key and secret empty to keep the current ones; they stay hidden.`
          : "The inbox belongs to one organization. Its agents get an email tool for it."
      }
      titleId="agent-mail-title"
      showCloseButton
      onClose={busy ? () => undefined : onClose}
    >
      <form className="space-y-3" onSubmit={(event) => void submit(event)}>
        <div>
          <Label htmlFor="am-org">Organization</Label>
          <Select
            id="am-org"
            value={orgId}
            disabled={editing !== null}
            onChange={(event) => {
              setOrgId(event.target.value);
              setTarget("");
            }}
          >
            <option value="">Pick an organization…</option>
            {choices.map((org) => (
              <option key={org.id} value={org.id}>
                {org.name} ({org.slug})
              </option>
            ))}
          </Select>
          {touched && problems.org ? <FieldError message={problems.org} /> : null}
        </div>
        <div>
          <Label htmlFor="am-inbox">Inbox ID</Label>
          <Input
            id="am-inbox"
            value={inboxId}
            autoComplete="off"
            spellCheck={false}
            readOnly={editing !== null}
            placeholder="support@agentmail.to"
            onChange={(event) => setInboxId(event.target.value)}
            onBlur={() => setTouched(true)}
          />
          {touched && problems.inbox ? <FieldError message={problems.inbox} /> : null}
        </div>
        <div>
          <Label htmlFor="am-key">AgentMail API Key</Label>
          <Input
            id="am-key"
            type="password"
            autoComplete="new-password"
            value={apiKey}
            placeholder={editing ? "Unchanged" : ""}
            onChange={(event) => setApiKey(event.target.value)}
          />
          {touched && problems.key ? <FieldError message={problems.key} /> : null}
          <FieldHint>Stored encrypted. No one can read it back here.</FieldHint>
        </div>
        <div>
          <Label htmlFor="am-secret">Webhook Secret</Label>
          <Input
            id="am-secret"
            type="password"
            autoComplete="new-password"
            value={webhookSecret}
            disabled={clearSecret}
            placeholder={editing?.hasWebhookSecret ? "Unchanged" : "whsec_…"}
            onChange={(event) => setWebhookSecret(event.target.value)}
          />
          {touched && problems.secret ? <FieldError message={problems.secret} /> : null}
          <FieldHint>
            The signing secret of the AgentMail webhook. Without it, the inbox doesn&apos;t take in
            mail; agents can still read and send.
          </FieldHint>
          {editing?.hasWebhookSecret ? (
            <label className="mt-1 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={clearSecret}
                onChange={(event) => setClearSecret(event.target.checked)}
              />
              Remove the webhook secret and stop taking in mail
            </label>
          ) : null}
        </div>
        <div>
          <Label htmlFor="am-target">Answers with</Label>
          <Select
            id="am-target"
            value={target}
            disabled={!orgId || targets === null}
            onChange={(event) => setTarget(event.target.value)}
          >
            <option value="">No one: mail isn&apos;t answered</option>
            {(targets ?? []).map((item) => (
              <option
                key={targetKey(item)}
                value={targetKey(item)}
                disabled={!item.published && targetKey(item) !== target}
              >
                {KIND_LABEL[item.kind]}: {item.name}
                {item.published ? "" : " (not published)"}
              </option>
            ))}
          </Select>
          {chosen && !chosen.published ? (
            <FieldHint>This one isn&apos;t published, so mail goes unanswered until it is.</FieldHint>
          ) : (
            <FieldHint>A published team or flow of the organization replies in the same thread.</FieldHint>
          )}
        </div>
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium">Enabled</p>
            <p className="text-xs text-slate-muted">Off: agents lose the tool and mail is not answered.</p>
          </div>
          <Switch checked={enabled} onChange={setEnabled} label="Enabled" />
        </div>
        {editing ? <CopyRow label="Webhook URL" value={editing.webhookUrl} /> : null}
        {error ? (
          <p role="alert" className="text-sm text-rose">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" size="sm" icon={<CloseIcon />} disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="accent" size="sm" icon={<SaveIcon />} disabled={busy}>
            {busy ? "Saving…" : editing ? "Save" : "Create Configuration"}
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
  row: MailInbox;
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
      await deleteInbox(await getAccessToken(), row);
      onDeleted();
    } catch (reason) {
      setError(formatApiError(reason));
      setBusy(false);
    }
  }

  return (
    <AdminFormDialog
      title={`Delete ${row.inboxId}`}
      subtitle={`Remove ${row.inboxId} from ${row.orgName}? Its agents lose the email tool and mail is no longer answered. The inbox itself stays on AgentMail.`}
      titleId="delete-agent-mail-title"
      showCloseButton
      onClose={busy ? () => undefined : onClose}
    >
      <form onSubmit={(event) => void submit(event)}>
        {error ? (
          <p role="alert" className="mb-2 text-sm text-rose">
            {error}
          </p>
        ) : null}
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
