import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, FieldHint, Label, Select, Textarea } from "@/components/ui/Field";
import { CopyIcon, ExternalLinkIcon, RefreshIcon, StopIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  canEnd,
  createSupportLink,
  endSupportGrant,
  listSupportGrants,
  listSupportPeople,
  roleLabel,
  type GrantStatus,
  type SupportGrant,
  type SupportLink,
  type SupportOrg,
  type SupportPerson,
  type SupportTarget,
} from "@/lib/api/support-mode";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

const TARGETS: Array<{ key: SupportTarget; label: string; path: string }> = [
  { key: "user", label: "User UI", path: "/" },
  { key: "admin", label: "Admin UI", path: "/admin" },
];

const STATUS: Record<GrantStatus, { label: string; tone: "success" | "info" | "neutral" | "warning" }> = {
  waiting: { label: "link not used", tone: "info" },
  active: { label: "signed in", tone: "success" },
  ended: { label: "ended", tone: "neutral" },
  expired: { label: "expired", tone: "neutral" },
  cancelled: { label: "cancelled", tone: "neutral" },
};

const GRID = "md:grid-cols-[1.4fr_1fr_0.6fr_1.4fr_0.8fr_0.8fr_72px]";

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** Sign in as someone in an organization, for support work. */
export function SupportMode({
  orgs,
  initialGrants,
}: {
  orgs: SupportOrg[];
  initialGrants: SupportGrant[];
}) {
  const { getAccessToken } = useAgentOsToken();
  const [orgId, setOrgId] = useState("");
  const [people, setPeople] = useState<SupportPerson[] | null>(null);
  const [userId, setUserId] = useState("");
  const [target, setTarget] = useState<SupportTarget>("user");
  const [reason, setReason] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<(SupportLink & { who: string }) | null>(null);
  const [copied, setCopied] = useState(false);
  const [grants, setGrants] = useState(initialGrants);
  const [ending, setEnding] = useState<string | null>(null);

  useEffect(() => {
    setUserId("");
    setTarget("user");
    if (!orgId) {
      setPeople(null);
      return;
    }
    let live = true;
    setPeople(null);
    void getAccessToken()
      .then((token) => listSupportPeople(token, orgId))
      .then((rows) => live && setPeople(rows))
      .catch((reason) => {
        if (!live) return;
        setPeople([]);
        setError(formatApiError(reason));
      });
    return () => {
      live = false;
    };
  }, [getAccessToken, orgId]);

  const person = people?.find((item) => item.id === userId) ?? null;
  const reasonProblem = reason.trim().length < 5 ? "Say why, in a few words." : null;
  const ready = Boolean(orgId && person && !reasonProblem);

  async function refresh() {
    try {
      setGrants(await listSupportGrants(await getAccessToken()));
    } catch (reason) {
      setError(formatApiError(reason));
    }
  }

  async function generate() {
    setTouched(true);
    if (!ready || !person) return;
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const made = await createSupportLink(await getAccessToken(), {
        orgId,
        userId: person.id,
        target,
        reason,
      });
      setLink({ ...made, who: person.email });
      setReason("");
      setTouched(false);
      await refresh();
    } catch (reason) {
      setError(formatApiError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function end(grant: SupportGrant) {
    setEnding(grant.id);
    setError(null);
    try {
      const next = await endSupportGrant(await getAccessToken(), grant.id);
      setGrants((current) => current.map((row) => (row.id === next.id ? next : row)));
      if (link?.id === grant.id) setLink(null);
    } catch (reason) {
      setError(formatApiError(reason));
    } finally {
      setEnding(null);
    }
  }

  return (
    <div className="space-y-5">
      <header>
        <h1 className="font-display text-2xl font-semibold tracking-tight">Support Mode</h1>
        <p className="mt-0.5 max-w-3xl text-sm text-slate-muted">
          Sign in as any person in any organization, to see what they see. The link works once,
          for 10 minutes; the session ends within an hour. Every step is in the audit log, and the
          person and their organization can see it.
        </p>
      </header>

      <section className="table-shell max-w-3xl space-y-4 rounded-xl p-5">
        <div>
          <Label htmlFor="sm-org">Select Organization</Label>
          <Select id="sm-org" value={orgId} onChange={(event) => setOrgId(event.target.value)}>
            <option value="">Choose an organization…</option>
            {orgs.map((org) => (
              <option key={org.id} value={org.id}>
                {org.name} ({org.people} {org.people === 1 ? "person" : "people"})
              </option>
            ))}
          </Select>
          {touched && !orgId ? <FieldError message="Pick an organization." /> : null}
        </div>
        <div>
          <Label htmlFor="sm-user">Select User</Label>
          <Select
            id="sm-user"
            value={userId}
            disabled={!orgId || people === null}
            onChange={(event) => {
              setUserId(event.target.value);
              const next = people?.find((item) => item.id === event.target.value);
              if (next && !next.adminUi) setTarget("user");
            }}
          >
            <option value="">
              {!orgId
                ? "Select an organization first"
                : people === null
                  ? "Loading…"
                  : people.length === 0
                    ? "No one here can be chosen"
                    : "Choose a person…"}
            </option>
            {(people ?? []).map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · {item.email} · {roleLabel(item.role)}
              </option>
            ))}
          </Select>
          {touched && orgId && !person ? <FieldError message="Pick a person." /> : null}
          <FieldHint>Platform admins and people whose access is off can&apos;t be chosen.</FieldHint>
        </div>

        <fieldset className="border-t border-line pt-4">
          <legend className="th-label mb-2">Target Application</legend>
          <div className="space-y-2">
            {TARGETS.map((item) => {
              const off = item.key === "admin" && person !== null && !person.adminUi;
              return (
                <label
                  key={item.key}
                  className={cn(
                    "flex items-center gap-3 rounded-lg border border-line px-3 py-2.5 text-sm",
                    target === item.key && "border-teal bg-teal/5",
                    off && "opacity-50",
                  )}
                >
                  <input
                    type="radio"
                    name="sm-target"
                    value={item.key}
                    checked={target === item.key}
                    disabled={off}
                    onChange={() => setTarget(item.key)}
                  />
                  <span className="font-medium">{item.label}</span>
                  <span className="mono-cell text-xs text-slate-muted">({item.path})</span>
                  {off ? (
                    <span className="text-xs text-slate-muted">— this person can&apos;t open it</span>
                  ) : null}
                </label>
              );
            })}
          </div>
        </fieldset>

        <div>
          <Label htmlFor="sm-reason">Reason</Label>
          <Textarea
            id="sm-reason"
            value={reason}
            maxLength={500}
            placeholder="Ticket 1234: can't see the Sales wing"
            onChange={(event) => setReason(event.target.value)}
          />
          {touched && reasonProblem ? <FieldError message={reasonProblem} /> : null}
          <FieldHint>Kept in the audit log, and shown to the organization&apos;s admins.</FieldHint>
        </div>

        {error ? (
          <p role="alert" className="text-sm text-rose">
            {error}
          </p>
        ) : null}

        <div className="border-t border-line pt-4">
          <Button
            variant="accent"
            className="w-full justify-center"
            icon={<ExternalLinkIcon />}
            disabled={busy || !ready}
            onClick={() => void generate()}
          >
            {busy ? "Generating…" : "Generate Login URL (for Incognito)"}
          </Button>
        </div>

        {link ? (
          <div aria-label="Login URL" className="rounded-lg border border-teal/30 bg-teal/5 p-3">
            <p className="text-sm font-medium">Login URL for {link.who}</p>
            <p className="text-xs text-slate-muted">
              Open it in a private (incognito) window. It works once, until {clock(link.expiresAt)}.
            </p>
            <div className="mt-2 flex items-center gap-2">
              <code className="mono-cell min-w-0 flex-1 truncate text-xs" title={link.url}>
                {link.url}
              </code>
              <Button
                variant="secondary"
                size="sm"
                icon={<CopyIcon />}
                onClick={() =>
                  void navigator.clipboard?.writeText(link.url).then(() => setCopied(true))
                }
              >
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
          </div>
        ) : null}
      </section>

      <section className="table-shell rounded-xl">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold">Support sessions</h2>
            <p className="text-xs text-slate-muted">Links made in the last 7 days.</p>
          </div>
          <Button variant="secondary" size="sm" icon={<RefreshIcon />} onClick={() => void refresh()}>
            Refresh
          </Button>
        </div>
        <div className="hidden border-b border-line px-4 py-2 md:block">
          <div className={cn("grid gap-3 th-label", GRID)}>
            <span>Person</span>
            <span>Organization</span>
            <span>Target</span>
            <span>Reason</span>
            <span>By</span>
            <span>Status</span>
            <span className="text-right">End</span>
          </div>
        </div>
        {grants.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-slate-muted">No support sessions yet.</p>
        ) : (
          <ul aria-label="Support sessions">
            {grants.map((grant) => (
              <li key={grant.id} className="border-b border-line/60 last:border-0">
                <div className={cn("grid items-center gap-3 px-4 py-2.5", GRID)}>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{grant.userName}</p>
                    <p className="truncate text-xs text-slate-muted">{grant.userEmail}</p>
                  </div>
                  <p className="truncate text-sm">{grant.orgName}</p>
                  <p className="text-sm">{grant.target === "admin" ? "Admin UI" : "User UI"}</p>
                  <p className="line-clamp-2 text-xs" title={grant.reason}>
                    {grant.reason}
                  </p>
                  <p className="truncate text-xs" title={grant.by}>
                    {grant.by}
                  </p>
                  <div>
                    <Badge dot tone={STATUS[grant.status].tone}>
                      {STATUS[grant.status].label}
                    </Badge>
                    <p className="mt-0.5 text-xs text-slate-muted">
                      {grant.status === "active" && grant.sessionEndsAt
                        ? `until ${clock(grant.sessionEndsAt)}`
                        : formatRelative(grant.createdAt)}
                    </p>
                  </div>
                  <div className="flex justify-end">
                    {canEnd(grant) ? (
                      <Button
                        variant="danger"
                        size="icon"
                        aria-label={`End support for ${grant.userEmail}`}
                        title={grant.status === "active" ? "End the session" : "Cancel the link"}
                        disabled={ending === grant.id}
                        onClick={() => void end(grant)}
                      >
                        <StopIcon />
                      </Button>
                    ) : null}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
