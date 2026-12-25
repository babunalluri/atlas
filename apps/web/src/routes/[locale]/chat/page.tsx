import { useRouter } from "@/i18n/navigation";
import { useEffect, useState } from "react";

import { getOnboardingStatus, getWorkspaceInfo } from "@/lib/api/admin";
import { useAgentOsToken } from "@/lib/auth/token";

const NO_WORKSPACE =
  "Your organization doesn't have an Atlas workspace yet. Ask an organization admin to create the workspace, or contact your Atlas platform administrator to provision access.";

/**
 * Resolves the signed-in user's tenant and redirects into their workspace:
 * `/t/{slug}/chat`. Kept for deep links and bookmarks; home no longer promotes this.
 */
export default function ChatEntryPage() {
  const router = useRouter();
  const { getAccessToken, isLoaded, isSignedIn } = useAgentOsToken();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isLoaded) return;
    if (!isSignedIn) {
      router.replace(
        `/sign-in?redirect_url=${encodeURIComponent("/chat")}`,
      );
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const token = await getAccessToken();
        if (!token || cancelled) return;
        const status = await getOnboardingStatus(token);
        if (cancelled) return;
        if (!status.provisioned) {
          // Only someone who can create the workspace is sent to do it; the admin
          // app sends everyone else here, so sending them back would loop.
          if (status.can_create) {
            router.replace("/admin/onboarding");
          } else {
            setError(NO_WORKSPACE);
          }
          return;
        }
        const workspace = await getWorkspaceInfo(token);
        if (cancelled) return;
        const slug = workspace.slug || status.tenant_slug;
        if (!slug) {
          setError("Workspace slug is missing.");
          return;
        }
        router.replace(`/t/${slug}/chat`);
      } catch (reason) {
        if (!cancelled) {
          setError(
            reason instanceof Error
              ? reason.message
              : "Could not open your workspace",
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getAccessToken, isLoaded, isSignedIn, router]);

  return (
    <main className="flex min-h-screen items-center justify-center px-6">
      <p className="text-sm text-slate-muted">
        {error ?? "Opening your workspace…"}
      </p>
    </main>
  );
}
