import { describe, expect, it, vi } from "vitest";

import { chooseSurface } from "@/lib/api/chat-surface";

const page = (slug: string, from: string) => ({ tenant: { slug }, from });

describe("chooseSurface", () => {
  it("gives a signed-in person their own page for a team they were given", async () => {
    const publicPage = vi.fn(async () => page("acme", "public"));
    const chosen = await chooseSurface("acme", "token", async () => page("acme", "mine"), publicPage);
    expect(chosen.from).toBe("mine");
    expect(publicPage).not.toHaveBeenCalled();
  });

  it("falls back to the public page when it isn't theirs, they're signed out, or they're in another workspace", async () => {
    const refused = async () => {
      throw new Error("404");
    };
    const publicPage = async () => page("acme", "public");
    expect((await chooseSurface("acme", "token", refused, publicPage)).from).toBe("public");
    expect((await chooseSurface("acme", null, async () => page("acme", "mine"), publicPage)).from).toBe("public");
    expect((await chooseSurface("acme", "token", async () => page("globex", "mine"), publicPage)).from).toBe("public");
  });

  it("lets the public page's own refusal through", async () => {
    await expect(
      chooseSurface("acme", null, async () => page("acme", "mine"), async () => {
        throw new Error("Published team not found");
      }),
    ).rejects.toThrow("Published team not found");
  });
});
