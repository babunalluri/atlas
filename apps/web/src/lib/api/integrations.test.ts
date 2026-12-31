import { afterEach, describe, expect, it, vi } from "vitest";

import {
  connectIntegration,
  connectResult,
  filterIntegrations,
  parseOrigins,
  scopeLabel,
  type IntegrationTool,
} from "./integrations";

const items: Array<{
  name: string;
  description: string;
  category: "communication" | "productivity";
  tools: IntegrationTool[];
}> = [
  {
    name: "Gmail",
    description: "Search, read and send email",
    category: "communication",
    tools: [{ name: "gmail_send", description: "", approval: true }],
  },
  {
    name: "Outlook",
    description: "Mail, calendar and OneDrive",
    category: "productivity",
    tools: [{ name: "outlook_list_events", description: "", approval: false }],
  },
];

describe("filterIntegrations", () => {
  it("searches names, descriptions and tools, then filters by category", () => {
    expect(filterIntegrations(items, "", "").map((i) => i.name)).toEqual(["Gmail", "Outlook"]);
    expect(filterIntegrations(items, "calendar", "").map((i) => i.name)).toEqual(["Outlook"]);
    expect(filterIntegrations(items, "GMAIL_SEND", "").map((i) => i.name)).toEqual(["Gmail"]);
    expect(filterIntegrations(items, "", "productivity").map((i) => i.name)).toEqual(["Outlook"]);
    expect(filterIntegrations(items, "gmail", "productivity")).toEqual([]);
  });
});

describe("parseOrigins", () => {
  it("keeps scheme and host, lowercased and without duplicates", () => {
    expect(
      parseOrigins("https://App.Example.com/\nhttp://localhost:5173, https://app.example.com"),
    ).toEqual({ origins: ["https://app.example.com", "http://localhost:5173"], problem: null });
  });

  it("refuses paths, plain http and non-URLs", () => {
    expect(parseOrigins("https://a.test/path").problem).toMatch(/scheme and host only/);
    expect(parseOrigins("http://portal.acme.test").problem).toMatch(/https/);
    expect(parseOrigins("not a url").problem).toMatch(/not an origin/);
    expect(parseOrigins("https://user@a.test").problem).toMatch(/scheme and host only/);
  });

  it("caps the list", () => {
    const many = Array.from({ length: 21 }, (_, i) => `https://h${i}.test`).join("\n");
    expect(parseOrigins(many).problem).toMatch(/At most 20/);
  });
});

describe("connectResult", () => {
  it("reads the redirect back from a connect flow", () => {
    expect(connectResult(new URLSearchParams("tab=x"))).toBeNull();
    expect(
      connectResult(new URLSearchParams("integration=gmail&integration_status=connected")),
    ).toEqual({ key: "gmail", ok: true, reason: "connected" });
    expect(
      connectResult(
        new URLSearchParams("integration=gmail&integration_status=error&integration_error=browser"),
      ),
    ).toEqual({ key: "gmail", ok: false, reason: "browser" });
    // Anything unknown in the address is not echoed back.
    expect(
      connectResult(new URLSearchParams("integration_status=error&integration_error=<script>")),
    ).toEqual({ key: "", ok: false, reason: "failed" });
  });
});

describe("scopeLabel", () => {
  it("prefers the catalogue's label and shortens Google scope URLs", () => {
    const options = [{ scope: "Mail.Send", label: "Send email" }];
    expect(scopeLabel(options, "Mail.Send")).toBe("Send email");
    expect(scopeLabel(options, "https://www.googleapis.com/auth/gmail.modify")).toBe(
      "gmail.modify",
    );
  });
});

describe("connectIntegration", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("lets the API set this browser's cookie, so the start link opens only here", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ url: "http://api.test/api/integrations/start?flow=x" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const url = await connectIntegration("token", "gmail", {});
    expect(url).toContain("/api/integrations/start");
    const [, init] = fetchMock.mock.calls[0];
    expect(init?.credentials).toBe("include");
  });
});
