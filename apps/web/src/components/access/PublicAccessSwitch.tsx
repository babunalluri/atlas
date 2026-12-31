import { useEffect, useState } from "react";

import { Switch } from "@/components/ui/Switch";
import { getWorkspaceInfo, setPublicAccess } from "@/lib/api/admin";
import { useAgentOsToken } from "@/lib/auth/token";

/**
 * Opens a published team or flow to anyone with its link: the public chat
 * page, the website embed and inbound email. Off by default; only workspace
 * admins see and change it (the API refuses everyone else).
 */
export function PublicAccessSwitch({
  kind,
  id,
  slug,
  initial,
  published,
}: {
  kind: "teams" | "workflows";
  id: string;
  slug: string;
  initial: boolean;
  published: boolean;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [admin, setAdmin] = useState(false);
  const [tenantSlug, setTenantSlug] = useState("");
  const [enabled, setEnabled] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const workspace = await getWorkspaceInfo(await getAccessToken());
        if (cancelled) return;
        setAdmin(workspace.can_administer === true);
        setTenantSlug(workspace.slug);
      } catch {
        // Not shown when the workspace can't be read.
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per page
  }, []);

  if (!admin) return null;

  async function change(value: boolean) {
    setBusy(true);
    setError(null);
    try {
      setEnabled(await setPublicAccess(await getAccessToken(), kind, id, value));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not change public access");
    } finally {
      setBusy(false);
    }
  }

  const noun = kind === "teams" ? "team" : "flow";
  const path = `/t/${tenantSlug}/${kind}/${slug}`;
  return (
    <section
      className="rounded-xl border border-line bg-surface p-4"
      data-testid="public-access"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold">Public chat</h2>
          <p className="mt-1 text-xs text-slate-muted">
            {enabled
              ? `Anyone with the link can chat with this ${noun}, without signing in: the public page, the website embed and inbound email. Runs use this workspace's credits.`
              : `Only signed-in people it is assigned to can use this ${noun}. Turn this on to put it on a public page, a website or an email address.`}
          </p>
          {enabled && tenantSlug ? (
            <p className="mt-2 font-mono text-xs" data-testid="public-link">
              {published ? path : `${path} (answers once a version is published)`}
            </p>
          ) : null}
          {error ? <p className="mt-2 text-xs text-danger">{error}</p> : null}
        </div>
        <Switch
          checked={enabled}
          onChange={(value) => void change(value)}
          label={`Public chat for this ${noun}`}
          disabled={busy}
        />
      </div>
    </section>
  );
}
