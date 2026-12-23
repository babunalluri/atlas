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
  role?: string | null;
} | null | undefined;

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

/** May open /admin at all: admins, and support users (desk only). */
export function canOpenAdminApp(workspace: DeskWorkspace): boolean {
  return supportDesk(workspace) !== null;
}

/** Where the "Admin" / "Support desk" link in the workspace should go. */
export function adminHomeHref(workspace: DeskWorkspace): string {
  return isSupportOnly(workspace) ? SUPPORT_DESK_HREF : ORG_ADMIN_HREF;
}
