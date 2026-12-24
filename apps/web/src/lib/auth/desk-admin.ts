/**
 * Desk → org admin. Tenant admins and Super Admin leave the customer /
 * trading desk for the admin app (Workflows, Agents, Configure).
 * End users never see this control.
 */

/** Org admin shell home — teams list (Signals ops, desk teams, etc.). */
export const ORG_ADMIN_HREF = "/admin/teams";

export function canOpenOrgAdmin(workspace: {
  can_administer?: boolean;
  role?: string | null;
} | null | undefined): boolean {
  if (!workspace || workspace.can_administer === false) return false;
  if (workspace.can_administer === true) return true;
  return workspace.role === "tenant_admin" || workspace.role === "platform_admin";
}

/** Support desk home: the only admin page support_l1 / support_l2 users get. */
export const SUPPORT_DESK_HREF = "/admin/support-tickets";

type DeskWorkspace = {
  can_administer?: boolean;
  can_support?: boolean;
  can_build?: boolean;
  role?: string | null;
} | null | undefined;

/** Builder home: builders get the admin app with only the build pages. */
export const BUILDER_HOME_HREF = "/admin/wings";

/** The admin pages a builder may open (the API allows the same, and no more). */
export const BUILDER_HREFS = [
  "/admin/onboarding",
  "/admin/wings",
  "/admin/teams",
  "/admin/workflows",
  "/admin/agents",
  "/admin/tools",
  "/admin/llms",
  "/admin/knowledge",
  "/admin/storages",
  "/admin/credentials",
  "/admin/secrets-variables",
] as const;

/** Builds the AI workspace but doesn't administer it (people, billing, alerts…). */
export function isBuilderOnly(workspace: DeskWorkspace): boolean {
  if (!workspace || canOpenOrgAdmin(workspace)) return false;
  return workspace.can_build === true || workspace.role === "builder";
}

export function builderMayOpen(pathname: string): boolean {
  return BUILDER_HREFS.some((href) => pathname === href || pathname.startsWith(`${href}/`));
}

/**
 * Which support desk this person works: "admin" (sees every ticket),
 * "support_l1", "support_l2", or null when they have no desk at all.
 */
export function supportDesk(
  workspace: DeskWorkspace,
): "admin" | "support_l1" | "support_l2" | null {
  if (canOpenOrgAdmin(workspace)) return "admin";
  if (workspace?.role === "support_l1" || workspace?.role === "support_l2") {
    return workspace.role;
  }
  return null;
}

/** Support users get the admin app with only the Support Tickets desk in it. */
export function isSupportOnly(workspace: DeskWorkspace): boolean {
  const desk = supportDesk(workspace);
  return desk === "support_l1" || desk === "support_l2";
}

/** May open /admin at all: admins, builders (build pages only) and support users (desk only). */
export function canOpenAdminApp(workspace: DeskWorkspace): boolean {
  return supportDesk(workspace) !== null || isBuilderOnly(workspace);
}

/** Where the "Admin" / "Build" / "Support desk" link in the workspace should go. */
export function adminHomeHref(workspace: DeskWorkspace): string {
  if (isBuilderOnly(workspace)) return BUILDER_HOME_HREF;
  return isSupportOnly(workspace) ? SUPPORT_DESK_HREF : ORG_ADMIN_HREF;
}
