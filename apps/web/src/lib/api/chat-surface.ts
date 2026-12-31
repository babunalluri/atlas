/**
 * The chat page of a team or flow (`/t/{tenant}/teams/{slug}`, `/t/{tenant}/workflows/{slug}`).
 *
 * People open it from their workspace for the teams and flows they were given;
 * visitors open it for the ones opened to the public. A signed-in person's page
 * comes from `/api/{teams|workflows}/{slug}/surface` (the server checks they may
 * run it); otherwise, or when that isn't theirs, from the public lookup.
 */

import { apiFetch } from "@/lib/agentos/client";
import { getPublicTeamChatSurface, getPublicWorkflowSurface } from "@/lib/api/admin";
import type { PublicTeamSurface, PublicWorkflowSurface } from "@/lib/api/types";
import { getAccessToken } from "@/lib/auth/token";

type Surface = { tenant: { slug: string } };

/** The signed-in page when there is one for this workspace, else the public page. */
export async function chooseSurface<T extends Surface>(
  tenantSlug: string,
  token: string | null,
  signedIn: (token: string) => Promise<T>,
  publicPage: () => Promise<T>,
): Promise<T> {
  if (token) {
    const mine = await signedIn(token).catch(() => null);
    // Signed in to another workspace: this one's page is only the public one.
    if (mine && mine.tenant.slug === tenantSlug) return mine;
  }
  return publicPage();
}

export async function getTeamChatSurface(tenantSlug: string, teamSlug: string): Promise<PublicTeamSurface> {
  return chooseSurface(
    tenantSlug,
    await getAccessToken(),
    (accessToken) =>
      apiFetch<PublicTeamSurface>(`/api/teams/${encodeURIComponent(teamSlug)}/surface`, { accessToken }),
    () => getPublicTeamChatSurface(tenantSlug, teamSlug),
  );
}

export async function getWorkflowChatSurface(
  tenantSlug: string,
  workflowSlug: string,
): Promise<PublicWorkflowSurface> {
  return chooseSurface(
    tenantSlug,
    await getAccessToken(),
    (accessToken) =>
      apiFetch<PublicWorkflowSurface>(`/api/workflows/${encodeURIComponent(workflowSlug)}/surface`, {
        accessToken,
      }),
    () => getPublicWorkflowSurface(tenantSlug, workflowSlug),
  );
}
