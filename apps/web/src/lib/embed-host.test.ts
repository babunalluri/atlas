import { describe, expect, it, vi } from "vitest";

import { tellHost, tokenFromMessage } from "@/lib/embed-host";

const parent = {};
const allowed = ["https://crm.example.com"];

describe("tokenFromMessage", () => {
  it("takes a token from the framing page on an allowed origin", () => {
    const got = tokenFromMessage(
      { origin: "https://crm.example.com", source: parent, data: { type: "atlas:token", token: "t1" } },
      allowed,
      parent,
    );
    expect(got).toEqual({ token: "t1", kind: "token", origin: "https://crm.example.com" });
  });

  it("ignores other origins, other windows and other messages", () => {
    const data = { type: "atlas:token", token: "t1", kind: "id_token" };
    expect(tokenFromMessage({ origin: "https://evil.example.com", source: parent, data }, allowed, parent)).toBeNull();
    expect(tokenFromMessage({ origin: allowed[0], source: {}, data }, allowed, parent)).toBeNull();
    expect(tokenFromMessage({ origin: allowed[0], source: parent, data: { type: "other" } }, allowed, parent)).toBeNull();
    expect(tokenFromMessage({ origin: allowed[0], source: parent, data: "atlas:token" }, allowed, parent)).toBeNull();
    expect(
      tokenFromMessage({ origin: allowed[0], source: parent, data: { type: "atlas:token", token: "x".repeat(9000) } }, allowed, parent),
    ).toBeNull();
    expect(tokenFromMessage({ origin: allowed[0], source: parent, data }, allowed, parent)?.kind).toBe("id_token");
  });
});

describe("tellHost", () => {
  it("posts only with an explicit target origin", () => {
    const postMessage = vi.fn();
    tellHost({ postMessage } as unknown as Window, ["https://a.example", "https://b.example"], { type: "atlas:ready" });
    expect(postMessage.mock.calls.map((call) => call[1])).toEqual(["https://a.example", "https://b.example"]);
  });
});
