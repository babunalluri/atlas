import { afterEach, describe, expect, it, vi } from "vitest";

import {
  EMPTY_ACTIVITY_FILTERS,
  activityQueryFromFilters,
  activityQueryString,
  formatDuration,
  formatTokens,
  giveFeedback,
  mapActivityDetail,
  statusLabel,
  statusTone,
} from "./activities";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("activity filters", () => {
  it("turns the filter bar into query params", () => {
    const query = activityQueryFromFilters(
      {
        ...EMPTY_ACTIVITY_FILTERS,
        channel: "slack",
        status: "running",
        target: "team:t1",
        q: "  refund ",
        start: "2026-12-01",
      },
      2,
    );
    expect(query).toMatchObject({
      channel: "slack",
      status: "running",
      targetType: "team",
      targetId: "t1",
      page: 2,
      pageSize: 25,
    });
    expect(new Date(query.start!).getDate()).toBe(1);
    const text = activityQueryString(query);
    expect(text).toContain("channel=slack");
    expect(text).toContain("target_type=team");
    expect(text).toContain("q=refund");
    expect(text).not.toContain("user_id");
    expect(activityQueryString({})).toBe("");
  });
});

describe("activity mapping", () => {
  it("maps a detail payload", () => {
    const detail = mapActivityDetail({
      id: "a1",
      session_id: "chat-1",
      name: "Refund",
      first_message: "Refund 42",
      channel: "chat",
      status: "completed",
      user_id: "u1",
      user_label: "Ann",
      target_type: "agent",
      target_id: "g1",
      target_name: "Refunds",
      run_count: 1,
      total_tokens: 120,
      duration_ms: 900,
      created_at: "2026-12-23T00:00:00Z",
      last_activity_at: "2026-12-23T00:01:00Z",
      tokens: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cache_read_tokens: 30 },
      runs: [
        {
          id: "r1",
          run_id: "run-1",
          name: "Agent run",
          status: "completed",
          message: "Refund 42",
          reply: "Done",
          error: null,
          started_at: "2026-12-23T00:00:00Z",
          ended_at: "2026-12-23T00:00:01Z",
          duration_ms: 900,
          model_id: "openai:gpt-4.1-mini",
          tokens: { input_tokens: 100 },
          steps: [{ name: "ToolCallCompleted", kind: "tool", status: "completed", tool_name: "lookup", at: "x" }],
        },
      ],
      runs_shown: 1,
      feedback: [{ id: "f1", rating: -1, user_label: "Ann", created_at: "x" }],
      pending_approvals: 2,
    });
    expect(detail.tokens).toMatchObject({ inputTokens: 100, cacheReadTokens: 30, reasoningTokens: 0 });
    expect(detail.runs[0]).toMatchObject({ runId: "run-1", modelId: "openai:gpt-4.1-mini" });
    expect(detail.runs[0].steps[0]).toMatchObject({ toolName: "lookup", arguments: null });
    expect(detail.feedback[0].rating).toBe(-1);
    expect(detail.pendingApprovals).toBe(2);
  });

  it("labels statuses and numbers", () => {
    expect(statusLabel("needs_input")).toBe("Needs input");
    expect(statusLabel(null)).toBe("Unknown");
    expect(statusTone("failed")).toBe("danger");
    expect(formatTokens(1234)).toBe("1,234");
    expect(formatTokens(45_600)).toBe("46k");
    expect(formatTokens(2_500_000)).toBe("2.5M");
    expect(formatDuration(850)).toBe("850 ms");
    expect(formatDuration(12_300)).toBe("12.3 s");
    expect(formatDuration(125_000)).toBe("2 min 5 s");
    expect(formatDuration(null)).toBe("—");
  });
});

describe("feedback", () => {
  it("posts a rating for a run", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await giveFeedback("t", "chat 1", { rating: 1, runId: "run-1", comment: " " });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/api/sessions/chat%201/feedback");
    expect(JSON.parse(String(init?.body))).toEqual({ rating: 1, run_id: "run-1" });
  });
});
