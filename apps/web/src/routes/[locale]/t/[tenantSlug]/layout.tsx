import { useEffect, useState } from "react";

import { getWorkspaceInfo } from "@/lib/api/admin";
import { useSession } from "@/lib/auth/session";
import { getAccessToken } from "@/lib/auth/token";
import { devAuth } from "@/lib/env";
import { navigate, type LayoutProps } from "@/lib/router";
import { inWorkspace } from "@/lib/workspace-path";

/**
 * Workspace pages show the signed-in person's own workspace. Someone who opens
 * another organization's workspace URL is moved to the same page in their own,
 * so the page never shows one organization's name over another's data. (The
 * API scopes every call to the person's own organization regardless.)
 */
export default function WorkspaceLayout({
  children,
  params,
}: LayoutProps<{ locale: string; tenantSlug: string }>) {
  const { status } = useSession();
  const bypass = devAuth();
  const [checked, setChecked] = useState(bypass);

  useEffect(() => {
    if (bypass || status === "loading") return;
    if (status !== "authenticated") {
      // Signed-out visitors: each page sends them to sign in.
      setChecked(true);
      return;
    }
    let cancelled = false;
    void (async () => {
      const token = await getAccessToken();
      const workspace = token ? await getWorkspaceInfo(token).catch(() => null) : null;
      if (cancelled) return;
      if (workspace?.slug && workspace.slug !== params.tenantSlug) {
        const target = inWorkspace(window.location.pathname, params.tenantSlug, workspace.slug);
        navigate(`${target}${window.location.search}`, { replace: true });
        return;
      }
      setChecked(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [bypass, status, params.tenantSlug]);

  if (!checked) return null;
  return <>{children}</>;
}
