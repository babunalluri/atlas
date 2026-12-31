import { describe, expect, it } from "vitest";

import { atlasSignedOutHomePath } from "@/lib/auth/sign-out";

describe("atlasSignedOutHomePath", () => {
  it("keeps a locale home path", () => {
    expect(atlasSignedOutHomePath("/en")).toBe("/en");
    expect(atlasSignedOutHomePath("/pt-BR")).toBe("/pt-BR");
    expect(atlasSignedOutHomePath("/")).toBe("/");
  });

  it("strips workspace, desk, and admin paths down to the locale home", () => {
    expect(atlasSignedOutHomePath("/en/t/acme/chat")).toBe("/en");
    expect(atlasSignedOutHomePath("/en/admin/agents")).toBe("/en");
    expect(atlasSignedOutHomePath("/t/acme/chat")).toBe("/");
  });

  it("reduces same-origin absolute URLs and rejects unsafe values", () => {
    expect(atlasSignedOutHomePath("http://localhost:3000/en")).toBe("/en");
    expect(atlasSignedOutHomePath("https://app.example/en/t/acme/chat")).toBe(
      "/en",
    );
    expect(atlasSignedOutHomePath("//evil.example/phish")).toBe("/");
    expect(atlasSignedOutHomePath("https://evil.example/en")).toBe("/en");
    expect(atlasSignedOutHomePath("")).toBe("/");
  });
});
