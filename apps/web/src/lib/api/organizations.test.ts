import { describe, expect, it } from "vitest";

import { packAccessContext, unpackAccessContext } from "@/lib/auth/access-context";

import {
  BULK_TEMPLATE,
  formatPairs,
  oidcBody,
  orgToken,
  parseBulkCsv,
  parseDomains,
  parseOrigins,
  parsePairs,
} from "./organizations";

describe("organization helpers", () => {
  it("acts in the chosen organization, replacing any open workspace", () => {
    expect(unpackAccessContext(orgToken("jwt", "org-2"))).toEqual({
      token: "jwt",
      platformTenantId: "org-2",
    });
    const alreadyPicked = packAccessContext("jwt", "org-1");
    expect(unpackAccessContext(orgToken(alreadyPicked, "org-2"))).toEqual({
      token: "jwt",
      platformTenantId: "org-2",
    });
  });

  it("reads domains, origins and key=value lines", () => {
    expect(parseDomains("@Acme.com, sales.acme.com\nacme.com")).toEqual(["acme.com", "sales.acme.com"]);
    expect(parseOrigins("https://crm.acme.com/\nhttp://localhost:5173")).toEqual([
      "https://crm.acme.com",
      "http://localhost:5173",
    ]);
    const pairs = parsePairs("prompt=login\n\nbad line\nacr_values = a=b");
    expect(pairs).toEqual({ prompt: "login", acr_values: "a=b" });
    expect(parsePairs(formatPairs(pairs))).toEqual(pairs);
  });

  it("never sends a blank client secret", () => {
    const base = {
      enabled: true,
      issuer: " https://login.acme.com ",
      clientId: "atlas",
      scopes: "openid email",
      endpoints: {},
      subjectClaim: "email" as const,
      extraParams: {},
      keepTokens: false,
      emailClaim: "",
      firstNameClaim: "",
      lastNameClaim: "",
      allowSignup: false,
      signupDomains: [],
      signupRole: "end_user" as const,
    };
    expect(oidcBody({ ...base, clientSecret: "  " }).client_secret).toBeNull();
    expect(oidcBody({ ...base, clientSecret: "s3cret" }).client_secret).toBe("s3cret");
    expect(oidcBody(base).issuer).toBe("https://login.acme.com");
  });
});

describe("bulk CSV", () => {
  it("reads the template and Command-style headers", () => {
    const { rows, problem } = parseBulkCsv(BULK_TEMPLATE);
    expect(problem).toBeNull();
    expect(rows).toEqual([
      {
        email: "ada@example.com",
        displayName: "Ada Lovelace",
        department: "Sales",
        designation: "Team lead",
        role: "user",
        wings: ["Sales Desk"],
        sendEmail: true,
      },
    ]);
    const command = parseBulkCsv(
      'email,username,permissions,persona_ids,send_email\r\nbo@x.com,"Bo, Jr.",admin,Desk A;Desk B,no\r\n',
    );
    expect(command.rows[0]).toMatchObject({
      email: "bo@x.com",
      displayName: "Bo, Jr.",
      role: "admin",
      wings: ["Desk A", "Desk B"],
      sendEmail: false,
    });
  });

  it("explains what's wrong", () => {
    expect(parseBulkCsv("").problem).toMatch(/header/);
    expect(parseBulkCsv("name,role\nA,user").problem).toMatch(/email column/);
    const many = ["email", ...Array.from({ length: 201 }, (_, i) => `p${i}@x.com`)].join("\n");
    expect(parseBulkCsv(many).problem).toMatch(/200/);
  });
});
