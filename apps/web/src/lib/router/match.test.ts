import { describe, expect, it } from "vitest";

import { buildRoutes, matchPath } from "@/lib/router/match";

const routes = buildRoutes(
  [
    "[locale]",
    "[locale]/(admin)/admin/teams",
    "[locale]/(admin)/admin/teams/new",
    "[locale]/(admin)/admin/teams/[teamId]",
    "[locale]/sign-in/[[...sign-in]]",
    "[locale]/t/[tenantSlug]/chat",
  ],
  ["", "[locale]", "[locale]/(admin)"],
  ["[locale]/(admin)"],
);

describe("folder routes", () => {
  it("prefers static segments over parameters", () => {
    expect(matchPath(routes, "/en/admin/teams/new")?.route.dir).toBe(
      "[locale]/(admin)/admin/teams/new",
    );
    expect(matchPath(routes, "/en/admin/teams/abc")?.params).toEqual({
      locale: "en",
      teamId: "abc",
    });
  });

  it("drops group folders from the URL but keeps their layouts", () => {
    const match = matchPath(routes, "/fr/admin/teams");
    expect(match?.route.layouts).toEqual(["", "[locale]", "[locale]/(admin)"]);
    expect(match?.route.loading).toBe("[locale]/(admin)");
  });

  it("matches optional catch-alls with and without a tail", () => {
    expect(matchPath(routes, "/en/sign-in")?.params["sign-in"]).toBe("");
    expect(matchPath(routes, "/en/sign-in/a/b")?.params["sign-in"]).toBe("a/b");
  });

  it("decodes parameters and rejects unknown paths", () => {
    expect(matchPath(routes, "/en/t/acme%20co/chat")?.params.tenantSlug).toBe("acme co");
    expect(matchPath(routes, "/en/nope/deeper")).toBeNull();
    expect(matchPath(routes, "/en")?.route.dir).toBe("[locale]");
  });
});
