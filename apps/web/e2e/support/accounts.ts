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
  | "otherOrgMember"
  | "authLockout"
  | "authReset"
  | "authPassword"
  | "authDevices"
  | "authDisable"
  | "authSignOut"
  | "authGoogle"
  | "authMicrosoft"
  | "authCallback"
  | "teamsMember";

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
  // One account per sign-in test that changes the account.
  authLockout: { email: "auth.lockout@acme.example.com", name: "Lockout Tester", org: "acme", role: "end_user" },
  authReset: { email: "auth.reset@acme.example.com", name: "Reset Tester", org: "acme", role: "end_user" },
  authPassword: { email: "auth.password@acme.example.com", name: "Password Tester", org: "acme", role: "end_user" },
  authDevices: { email: "auth.devices@acme.example.com", name: "Devices Tester", org: "acme", role: "end_user" },
  authDisable: { email: "auth.disable@acme.example.com", name: "Disable Tester", org: "acme", role: "end_user" },
  authSignOut: { email: "auth.signout@acme.example.com", name: "Sign-out Tester", org: "acme", role: "end_user" },
  authGoogle: { email: "auth.google@acme.example.com", name: "Google Tester", org: "acme", role: "end_user" },
  authMicrosoft: { email: "auth.microsoft@acme.example.com", name: "Microsoft Tester", org: "acme", role: "end_user" },
  authCallback: { email: "auth.callback@acme.example.com", name: "Callback Tester", org: "acme", role: "tenant_admin" },
  // Giving a person teams replaces their whole list, so that test has its own person.
  teamsMember: { email: "teams.member@acme.example.com", name: "Teams Tester", org: "acme", role: "end_user" },
};

/** The organizations the first migration creates (slug → tenant id). */
export const ORGS = {
  acme: { slug: "acme", tenantId: "11111111-1111-1111-1111-111111111111", name: "Acme Corp" },
  globex: { slug: "globex", tenantId: "22222222-2222-2222-2222-222222222222", name: "Globex Inc" },
} as const;
