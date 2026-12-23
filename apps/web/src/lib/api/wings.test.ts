import { afterEach, describe, expect, it, vi } from "vitest";

import {
  collectRunContent,
  listWings,
  mapDashboard,
  mapWingDetail,
  updateWing,
} from "./wings";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(body: unknown, status = 200) {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("wing mapping", () => {
  it("maps a wing with members and users", () => {
    const wing = mapWingDetail({
      id: "w1",
      slug: "sales-lead",
      name: "Sales Lead",
      designation: "Owns pipeline",
      intro: "",
      department: { id: "d1", name: "Sales" },
      category: null,
      avatar_url: null,
      status: "active",
      kpis: [{ name: "Win rate", description: "Deals won", criteria: ">= 30%" }],
      created_by: "u1",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
      member_count: 1,
      user_count: 2,
      members: [
        {
          target_type: "tool",
          config_id: "t1",
          slug: "crm",
          name: "CRM",
          description: null,
          published: true,
          position: 0,
        },
      ],
      user_ids: ["u1", "u2"],
    });
    expect(wing.department).toEqual({ id: "d1", name: "Sales" });
    expect(wing.members[0]).toMatchObject({ targetType: "tool", configId: "t1", published: true });
    expect(wing.userIds).toEqual(["u1", "u2"]);
    expect(wing.kpis[0].criteria).toBe(">= 30%");
  });

  it("maps a dashboard and its targets", () => {
    const dashboard = mapDashboard({
      id: "d1",
      wing_id: "w1",
      name: "Pipeline",
      icon: "gauge",
      version: 4,
      size_bytes: 120,
      position: 0,
      updated_by: "u1",
      updated_at: "2026-12-02T00:00:00Z",
      html: "<p>hi</p>",
      allowed_targets: [{ type: "team", id: "t1", slug: "sales", name: "Sales" }],
    });
    expect(dashboard.version).toBe(4);
    expect(dashboard.allowedTargets).toEqual([
      { type: "team", id: "t1", slug: "sales", name: "Sales", published: true },
    ]);
  });
});

describe("wing requests", () => {
  it("sends list filters as query parameters", async () => {
    const fetchMock = stubFetch({ items: [], counts: { active: 2 } });
    const result = await listWings("tok", { q: " sales ", status: "active", departmentId: "d1" });
    const url = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(url).toContain("/admin/wings?q=sales&status=active&department_id=d1");
    expect(result.counts).toEqual({ active: 2 });
  });

  it("omits the status filter for all", async () => {
    const fetchMock = stubFetch({ items: [], counts: {} });
    await listWings("tok", { status: "all" });
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(/\/admin\/wings$/);
  });

  it("clears the department explicitly on update", async () => {
    const fetchMock = stubFetch({ id: "w1", members: [], user_ids: [] });
    await updateWing("tok", "w1", { departmentId: null, name: "X" });
    const init = (fetchMock.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({ name: "X", clear_department: true });
  });
});

describe("collectRunContent", () => {
  it("joins RunContent chunks and reports errors", () => {
    const text = [
      'data: {"event":"RunContent","content":"Hel"}',
      "",
      'data: {"event":"RunContent","content":"lo"}',
      ": keep-alive",
      'data: {"event":"RunCompleted"}',
    ].join("\n");
    expect(collectRunContent(text)).toEqual({ content: "Hello", error: null });
    expect(collectRunContent('data: {"event":"RunError","content":"boom"}').error).toBe("boom");
  });
});
