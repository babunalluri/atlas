import { describe, expect, it } from "vitest";

import {
  adminHomeHref,
  BUILDER_HOME_HREF,
  builderMayOpen,
  canOpenAdminApp,
  canOpenOrgAdmin,
  isBuilderOnly,
  ORG_ADMIN_HREF,
} from "@/lib/auth/desk-admin";

describe("canOpenOrgAdmin", () => {
  it("shows Admin for tenant admins", () => {
    expect(
      canOpenOrgAdmin({ can_administer: true, role: "tenant_admin" }),
    ).toBe(true);
  });

  it("shows Admin for Super Admin", () => {
    expect(
      canOpenOrgAdmin({ can_administer: true, role: "platform_admin" }),
    ).toBe(true);
  });

  it("hides Admin for end users", () => {
    expect(
      canOpenOrgAdmin({ can_administer: false, role: "end_user" }),
    ).toBe(false);
  });

  it("hides Admin when workspace is missing", () => {
    expect(canOpenOrgAdmin(null)).toBe(false);
  });

  it("uses tenant_admin / platform_admin when can_administer is omitted", () => {
    expect(canOpenOrgAdmin({ role: "tenant_admin" })).toBe(true);
    expect(canOpenOrgAdmin({ role: "platform_admin" })).toBe(true);
    expect(canOpenOrgAdmin({ role: "end_user" })).toBe(false);
  });
});

describe("ORG_ADMIN_HREF", () => {
  it("opens the org admin app home", () => {
    expect(ORG_ADMIN_HREF).toBe("/admin/teams");
  });
});

describe("builders", () => {
  const builder = { can_administer: false, can_build: true, role: "builder" };

  it("open the admin app with only the build pages", () => {
    expect(isBuilderOnly(builder)).toBe(true);
    expect(canOpenAdminApp(builder)).toBe(true);
    expect(adminHomeHref(builder)).toBe(BUILDER_HOME_HREF);
  });

  it("admins are not builder-only, members are neither", () => {
    expect(isBuilderOnly({ can_administer: true, can_build: true, role: "tenant_admin" })).toBe(false);
    expect(isBuilderOnly({ can_administer: false, can_build: false, role: "end_user" })).toBe(false);
    expect(canOpenAdminApp({ can_administer: false, can_build: false, role: "end_user" })).toBe(false);
  });

  it("may open build pages and nothing else", () => {
    for (const path of ["/admin/wings", "/admin/agents/abc", "/admin/storages/s/tables/t", "/admin/credentials", "/admin/secrets-variables"]) {
      expect(builderMayOpen(path)).toBe(true);
    }
    for (const path of ["/admin", "/admin/users", "/admin/billing", "/admin/memory", "/admin/wingsx", "/admin/activities"]) {
      expect(builderMayOpen(path)).toBe(false);
    }
  });
});
