import { describe, expect, it } from "vitest";

import { platformSecretBody } from "./platform-secrets";

const input = {
  name: " DB_PASSWORD ",
  kind: "secret" as const,
  value: "s3cret",
  description: " Shared database ",
  exposure: "platform_tools" as const,
  tools: ["signed_rest_api"],
  orgOverride: false,
};

describe("platformSecretBody", () => {
  it("sends the name, kind and value when creating", () => {
    expect(platformSecretBody(input, false)).toEqual({
      name: "DB_PASSWORD",
      kind: "secret",
      value: "s3cret",
      description: "Shared database",
      exposure: "platform_tools",
      tools: ["signed_rest_api"],
      org_override: false,
    });
  });

  it("leaves the value out of an edit when none was typed, so the secret is kept", () => {
    const body = platformSecretBody({ ...input, value: "  " }, true);
    expect(body).not.toHaveProperty("value");
    expect(body).not.toHaveProperty("name");
    expect(platformSecretBody(input, true)).toHaveProperty("value", "s3cret");
  });
});
