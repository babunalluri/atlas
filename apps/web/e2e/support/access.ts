/**
 * Who may open which page, and where everyone else ends up. These are the rules
 * the web app enforces (admin layout, AdminShell, desk-admin.ts, workspace layout);
 * the API enforces the same on every call, and the module specs check that side.
 */
import { ACCOUNTS, ORGS, type RoleKey } from "./accounts";
import { LOCALE } from "./env";
import type { PageRoute } from "./pages";

export type Visitor = RoleKey | "anon";

export type Expectation =
  | { kind: "render" }
  | { kind: "redirect"; to: string | RegExp }
  | { kind: "signin" };

const L = `/${LOCALE}`;

/** Build pages a builder may open (desk-admin.ts BUILDER_HREFS). */
const BUILDER_PAGES = [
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
];

/** Pages that create a draft and open it. */
const CREATE_AND_OPEN: Record<string, string> = {
  "/admin/agents/new": "/admin/agents/",
  "/admin/teams/new": "/admin/teams/",
  "/admin/workflows/new": "/admin/workflows/",
};

/** Old admin URLs that forward to their new page. */
const FORWARDS: Record<string, string> = {
  "/admin/customers": "/admin/users",
  "/admin/memories": "/admin/memory",
  "/admin/platform/tenants": "/admin/organizations",
  "/admin/user-vault": "/admin/users",
};

/** Workspace pages that load one item by slug before anything else. */
const WORKSPACE_ITEM_PAGES = [
  "/t/:tenantSlug/chat/:agentSlug",
  "/t/:tenantSlug/teams/:teamSlug",
  "/t/:tenantSlug/workflows/:workflowSlug",
];

const UUID = "[0-9a-f-]{36}";

function ownChat(visitor: RoleKey): string {
  return `${L}/t/${ORGS[ACCOUNTS[visitor].org].slug}/chat`;
}

function isAdmin(visitor: Visitor): boolean {
  return visitor === "platformAdmin" || visitor === "tenantAdmin" || visitor === "otherOrgAdmin";
}

function isSupport(visitor: Visitor): boolean {
  return visitor === "supportL1" || visitor === "supportL2";
}

function isMember(visitor: Visitor): boolean {
  return visitor === "member" || visitor === "member2" || visitor === "otherOrgMember";
}

/** The admin path of a pattern: /:locale/admin/agents/:agentId → /admin/agents/:agentId */
function appPath(route: PageRoute): string {
  return route.pattern.replace(/^\/:locale/, "") || "/";
}

export function expectationFor(visitor: Visitor, route: PageRoute): Expectation {
  const path = appPath(route);

  if (path === "/") {
    return visitor === "anon" ? { kind: "render" } : { kind: "redirect", to: ownChat(visitor) };
  }
  if (path.startsWith("/sign-in") || path.startsWith("/sign-up")) {
    return visitor === "anon" ? { kind: "signin" } : { kind: "redirect", to: ownChat(visitor) };
  }
  if (path === "/reset-password" || path === "/support-sign-in" || path.startsWith("/embed/")) {
    return { kind: "render" };
  }
  if (path === "/chat") {
    return visitor === "anon" ? { kind: "signin" } : { kind: "redirect", to: ownChat(visitor) };
  }
  if (path.startsWith("/t/:tenantSlug")) {
    // A team or flow may be open to the public, so these pages look the item up
    // first; with made-up slugs a signed-out visitor sees "not found" (the module
    // specs check the real items, public and not).
    if (visitor === "anon") {
      return WORKSPACE_ITEM_PAGES.includes(path) ? { kind: "render" } : { kind: "signin" };
    }
    // Everyone sees their own workspace; another organization's URL moves them to theirs.
    if (ACCOUNTS[visitor].org !== "acme") {
      const rest = path.replace("/t/:tenantSlug", "").replace(/:[A-Za-z]+/g, "[^/]+");
      return { kind: "redirect", to: new RegExp(`^${L}/t/${ORGS[ACCOUNTS[visitor].org].slug}${rest}$`) };
    }
    return { kind: "render" };
  }
  if (path === "/admin" || path.startsWith("/admin/")) {
    if (visitor === "anon") return { kind: "signin" };
    if (isMember(visitor)) return { kind: "redirect", to: ownChat(visitor) };
    if (isSupport(visitor)) {
      return path.startsWith("/admin/support-tickets")
        ? { kind: "render" }
        : { kind: "redirect", to: `${L}/admin/support-tickets` };
    }
    const builderOnly = visitor === "builder";
    if (builderOnly && !BUILDER_PAGES.some((p) => path === p || path.startsWith(`${p}/`))) {
      return { kind: "redirect", to: `${L}/admin/wings` };
    }
    if (path === "/admin") {
      return { kind: "redirect", to: builderOnly ? `${L}/admin/wings` : `${L}/admin/teams` };
    }
    if (FORWARDS[path]) return { kind: "redirect", to: `${L}${FORWARDS[path]}` };
    if (CREATE_AND_OPEN[path]) {
      return { kind: "redirect", to: new RegExp(`^${L}${CREATE_AND_OPEN[path]}${UUID}$`) };
    }
    if (isAdmin(visitor) || builderOnly) return { kind: "render" };
  }
  throw new Error(`No access rule for ${visitor} on ${route.pattern}`);
}
