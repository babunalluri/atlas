import { describe, expect, it } from "vitest";

import { inWorkspace } from "@/lib/workspace-path";

describe("inWorkspace", () => {
  it("moves a workspace path to another workspace", () => {
    expect(inWorkspace("/en/t/acme/chat", "acme", "globex")).toBe("/en/t/globex/chat");
    expect(inWorkspace("/en/t/acme/teams/support", "acme", "globex")).toBe("/en/t/globex/teams/support");
    expect(inWorkspace("/en/t/acme", "acme", "globex")).toBe("/en/t/globex");
  });

  it("matches the whole slug only", () => {
    expect(inWorkspace("/en/t/acme-old/chat", "acme", "globex")).toBe("/en/t/acme-old/chat");
  });
});
