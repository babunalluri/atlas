import { afterEach, describe, expect, it, vi } from "vitest";

import { backendTeamSettings, mapTeamSettings } from "./admin";
import { createTeamFromTemplate, generateTeamDraft, listTeamTemplates } from "./team-tasks";
import { DEFAULT_TEAM_SETTINGS } from "./types";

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

function sentBody(fetchMock: ReturnType<typeof stubFetch>): unknown {
  const init = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  return JSON.parse(String(init[1].body));
}

describe("team settings mapping", () => {
  it("fills defaults for an old version without settings", () => {
    expect(mapTeamSettings(null)).toEqual({ ...DEFAULT_TEAM_SETTINGS, suggestiveActions: [], knowledgeBaseIds: [] });
  });

  it("round-trips settings and drops approval without planning", () => {
    const settings = mapTeamSettings({
      expected_output: "A table",
      planning: false,
      requires_approval: true,
      tool_call_limit: 12,
      hidden: true,
      suggestive_actions: [{ label: " Refund ", prompt: "Refund order 42" }],
      knowledge_base_ids: ["kb-1", "kb-2"],
    });
    expect(settings.knowledgeBaseIds).toEqual(["kb-1", "kb-2"]);
    expect(settings.toolCallLimit).toBe(12);
    expect(settings.suggestiveActions[0]).toEqual({
      label: " Refund ",
      description: "",
      prompt: "Refund order 42",
      active: true,
    });
    const back = backendTeamSettings(settings);
    expect(back.requires_approval).toBe(false);
    expect(back.expected_output).toBe("A table");
    expect(back.hidden).toBe(true);
    expect(back.suggestive_actions?.[0].label).toBe("Refund");
    expect(back.knowledge_base_ids).toEqual(["kb-1", "kb-2"]);
  });
});

describe("team-tasks client", () => {
  it("maps templates", async () => {
    stubFetch([
      {
        id: "t1",
        name: "Support desk",
        description: "",
        category: null,
        mode: "lite",
        model_id: "openai:gpt-4.1-mini",
        member_count: 0,
        tool_count: 2,
        created_by: "u1",
        created_at: "2026-12-23T00:00:00Z",
      },
    ]);
    const [template] = await listTeamTemplates("token");
    expect(template).toMatchObject({ mode: "lite", toolCount: 2, memberCount: 0 });
  });

  it("creates a team from a template", async () => {
    const fetchMock = stubFetch({ id: "team-9" }, 201);
    const id = await createTeamFromTemplate("token", "t 1", { name: "Desk", slug: "desk" });
    expect(id).toBe("team-9");
    expect(String((fetchMock.mock.calls[0] as unknown as [string])[0])).toContain("/admin/team-templates/t%201/use");
    expect(sentBody(fetchMock)).toEqual({ name: "Desk", slug: "desk" });
  });

  it("maps a generated team draft", async () => {
    const fetchMock = stubFetch({
      name: "Billing",
      slug: "billing",
      description: "",
      mode: "coordinate",
      instructions: "Help",
      expected_output: "",
      success_criteria: "",
      member_config_ids: ["a1"],
      tool_definition_ids: [],
      suggestive_actions: [{ label: "Invoice", prompt: "Find my invoice" }],
    });
    const draft = await generateTeamDraft("token", "Answer billing questions");
    expect(draft.memberConfigIds).toEqual(["a1"]);
    expect(draft.suggestiveActions[0].active).toBe(true);
    expect(sentBody(fetchMock)).toEqual({ prompt: "Answer billing questions" });
  });
});
