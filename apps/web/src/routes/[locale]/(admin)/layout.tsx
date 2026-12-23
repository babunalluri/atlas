import { Suspense, useEffect, useState } from "react";

import { AdminPageSkeleton } from "@/components/layout/AdminPageSkeleton";
import { AdminShell } from "@/components/layout/AdminShell";
import { getWorkspaceInfo } from "@/lib/api/admin";
import {
  allowsAdminApp,
  claimsAllowAdmin,
  localePrefixedPath,
  workspaceDeskHref,
} from "@/lib/auth/post-login";
import { useSession } from "@/lib/auth/session";
import { getAccessToken } from "@/lib/auth/token";
import { devAuth } from "@/lib/env";
import { navigate, type LayoutProps } from "@/lib/router";

/**
 * Admin app guard. Signed-out visitors get the sign-in dialog; signed-in users
 * without admin rights go to their workspace. The API enforces the same rules
 * on every call — this only decides which screen to show.
 */
export default function AdminLayout({ children, params }: LayoutProps<{ locale: string }>) {
  const { locale } = params;
  const { data: session, status } = useSession();
  const bypass = devAuth();
  const [allowed, setAllowed] = useState(bypass);
  const accessToken = session?.accessToken;
  const orgRole = session?.orgRole;

  useEffect(() => {
    if (bypass || status === "loading") return;
    if (status === "unauthenticated" || !accessToken) {
      const here = window.location.pathname + window.location.search;
      navigate(`/${locale}?signin=1&callbackUrl=${encodeURIComponent(here)}`, {
        replace: true,
      });
      return;
    }
    if (claimsAllowAdmin({ accessToken, orgRole })) {
      setAllowed(true);
      return;
    }
    let cancelled = false;
    void (async () => {
      const token = (await getAccessToken()) ?? accessToken;
      const workspace = await getWorkspaceInfo(token).catch(() => null);
      if (cancelled) return;
      if (allowsAdminApp({ accessToken, orgRole, workspace })) {
        setAllowed(true);
        return;
      }
      const dest = workspace?.slug
        ? localePrefixedPath(locale, workspaceDeskHref(workspace.slug))
        : localePrefixedPath(locale, "/chat");
      navigate(dest, { replace: true });
    })();
    return () => {
      cancelled = true;
    };
  }, [bypass, status, accessToken, orgRole, locale]);

  if (!allowed) return <AdminPageSkeleton />;
  return (
    <AdminShell>
      <Suspense fallback={<AdminPageSkeleton />}>{children}</Suspense>
    </AdminShell>
  );
}
