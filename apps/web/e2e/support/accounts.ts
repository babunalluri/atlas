/**
 * The fixed accounts seeded by `python -m app.e2e.seed` (apps/backend/src/app/e2e/seed.py).
 * Keep both lists in step.
 */
export const PASSWORD = "E2e-Atlas-pass-2026";

export type RoleKey =
  | "platformAdmin"
  | "tenantAdmin"
  | "builder"
  | "supportL1"
  | "supportL2"
  | "member"
  | "member2"
  | "otherOrgAdmin"
  | "otherOrgMember";

export type Account = {
  email: string;
  name: string;
  org: "acme" | "globex";
  /** The role in the organization; null for the platform admin (no membership). */
  role: "tenant_admin" | "builder" | "support_l1" | "support_l2" | "end_user" | null;
};

export const ACCOUNTS: Record<RoleKey, Account> = {
  platformAdmin: { email: "platform@atlas.example.com", name: "Platform Admin", org: "acme", role: null },
  tenantAdmin: { email: "admin@acme.example.com", name: "Acme Admin", org: "acme", role: "tenant_admin" },
  builder: { email: "builder@acme.example.com", name: "Acme Builder", org: "acme", role: "builder" },
  supportL1: { email: "l1@acme.example.com", name: "Acme Support L1", org: "acme", role: "support_l1" },
  supportL2: { email: "l2@acme.example.com", name: "Acme Support L2", org: "acme", role: "support_l2" },
  member: { email: "member@acme.example.com", name: "Acme Member", org: "acme", role: "end_user" },
  member2: { email: "member2@acme.example.com", name: "Acme Member Two", org: "acme", role: "end_user" },
  otherOrgAdmin: { email: "admin@globex.example.com", name: "Globex Admin", org: "globex", role: "tenant_admin" },
  otherOrgMember: { email: "member@globex.example.com", name: "Globex Member", org: "globex", role: "end_user" },
};

/** The organizations the first migration creates (slug → tenant id). */
export const ORGS = {
  acme: { slug: "acme", tenantId: "11111111-1111-1111-1111-111111111111", name: "Acme Corp" },
  globex: { slug: "globex", tenantId: "22222222-2222-2222-2222-222222222222", name: "Globex Inc" },
} as const;
