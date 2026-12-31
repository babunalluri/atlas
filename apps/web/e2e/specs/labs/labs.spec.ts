/**
 * Labs: evaluations of a pinned team or flow version (made on the evals page, run now,
 * every case's expected and actual answer kept), learnings kept for the organization's
 * own people, the run metrics, pending approvals decided through the API, and the
 * traces API. Each is for the organization's admins, and only its own.
 */
import { addPerson, publishedAgent, publishedTeam, runTeam, unique, wing, workspaceOfOne } from "../../support/build";
import { at, expect, expectRendered, pathOf, test } from "../../support/fixtures";

type EvalRun = { id: string; status: string; passed: boolean; score: number; total_cases: number; passed_cases: number; case_results: { case_key: string; actual_output: string; passed: boolean; evaluator: string }[] };
type EvalDefinition = { id: string; name: string; slug: string; suite: string; target_type: string; target_id: string; version_id: string; cases: unknown[]; pass_threshold: number; latest_run: EvalRun | null; runs: EvalRun[] };
type Target = { target_type: string; target_id: string; version_id: string; name: string; version_status: string };
type Learning = { learning_id: string; learning_type: string; content: Record<string, unknown>; user_id: string | null };
type Approval = { id: string; tool_name: string; status: string; session_id: string | null; redacted_arguments: unknown };
type Trace = { id: string; session_id: string; target_type: string; target_id: string; user_id: string; status: string; span_count: number };

async function setUp(standins: Parameters<typeof workspaceOfOne>[0], apiAs: Parameters<typeof workspaceOfOne>[1]) {
  const ws = await workspaceOfOne(standins, apiAs);
  const tag = unique("l").slice(-6).replace(/-/g, "");
  const agent = await publishedAgent(ws.api, `Clerk ${tag}`);
  const team = await publishedTeam(ws.api, agent.id, `Desk ${tag}`);
  return { ws, tag, agent, team };
}

function evalBody(team: { id: string }, versionId: string, slug: string, cases: { key: string; input: string; expected: string; evaluator?: string }[]) {
  return {
    name: `Eval ${slug}`,
    slug,
    target_type: "team",
    target_id: team.id,
    version_id: versionId,
    cases: cases.map((c) => ({ key: c.key, name: `Case ${c.key}`, input: c.input, expected_output: c.expected, evaluator: c.evaluator ?? "contains" })),
  };
}

test.describe("labs", () => {
  test("[LABS-001] an evaluation of a pinned version: made on the page, run now, each case's answer kept; edited and deleted", async ({ pageAs, standins, apiAs }) => {
    const { ws, tag, team } = await setUp(standins, apiAs);
    const targets = await ws.api.get<Target[]>("/api/admin/evals/targets/catalog");
    const target = targets.find((t) => t.target_id === team.id)!;
    expect(target).toMatchObject({ target_type: "team", version_status: "published" });

    // Made on the evals page: it opens on its own page, run now.
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/evals"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Evals that ship with the product." })).toBeVisible();
    await expect(page.getByText("No evals yet. Create a smoke check above.")).toBeVisible();
    await page.getByLabel("New smoke eval").fill(`Smoke ${tag}`);
    await page.locator("#eval-target").fill(team.name);
    await page.getByRole("option", { name: new RegExp(team.name) }).click();
    await page.getByLabel("Eval prompt").fill(`#reply Refunds take 5 days ${tag}`);
    await page.getByLabel("Expected answer or criteria").fill("5 days");
    await page.getByRole("button", { name: "Create eval" }).click();
    await expect.poll(() => pathOf(page), { timeout: 15_000 }).toMatch(/\/admin\/evals\/[0-9a-f-]{36}$/);
    // Its address opens it directly too.
    await page.goto(page.url());
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: `Smoke ${tag}`, level: 1 })).toBeVisible();
    await expect(page.getByText("This pinned version has not been evaluated.")).toBeVisible();
    await page.getByRole("button", { name: "Run now" }).click();
    await expect(page.getByText("passed", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(`Refunds take 5 days ${tag}`, { exact: true }).first()).toBeVisible();
    await page.getByRole("link", { name: "← All evals" }).click();
    await expect(page.getByRole("link", { name: new RegExp(`Smoke ${tag}`) })).toBeVisible();

    // Through the API: two cases, one failing; the run keeps both answers.
    const made = await ws.api.post<EvalDefinition>("/api/admin/evals", evalBody(team, target.version_id, `two-${tag}`, [
      { key: "right", input: `#reply Open 9 to 5 ${tag}`, expected: "9 to 5" },
      { key: "wrong", input: `#reply Closed on Sunday ${tag}`, expected: "open on Sunday" },
    ]), 201);
    expect(made).toMatchObject({ suite: "smoke", target_type: "team", target_id: team.id, version_id: target.version_id, latest_run: null });
    const run = await ws.api.post<EvalRun>(`/api/admin/evals/${made.id}/runs`, undefined, 201);
    expect(run).toMatchObject({ total_cases: 2, passed_cases: 1, passed: false, score: 0.5 });
    expect(run.case_results.find((c) => c.case_key === "right")).toMatchObject({ passed: true, actual_output: `Open 9 to 5 ${tag}` });
    expect(run.case_results.find((c) => c.case_key === "wrong")).toMatchObject({ passed: false });
    expect(await ws.api.get<EvalRun>(`/api/admin/evals/runs/${run.id}`)).toMatchObject({ id: run.id, passed_cases: 1 });
    expect((await ws.api.get<EvalDefinition>(`/api/admin/evals/${made.id}`)).runs[0]).toMatchObject({ id: run.id });

    // A lower threshold passes it; a fixed case passes outright.
    await ws.api.patch(`/api/admin/evals/${made.id}`, { pass_threshold: 0.5 });
    expect((await ws.api.post<EvalRun>(`/api/admin/evals/${made.id}/runs`, undefined, 201)).passed).toBe(true);
    const edited = await ws.api.patch<EvalDefinition>(`/api/admin/evals/${made.id}`, { name: `Renamed ${tag}`, cases: [{ key: "right", name: "Right", input: `#reply Open 9 to 5 ${tag}`, expected_output: "9 to 5", evaluator: "exact" }] });
    expect(edited).toMatchObject({ name: `Renamed ${tag}`, cases: [expect.objectContaining({ evaluator: "exact" })] });
    expect((await ws.api.post<EvalRun>(`/api/admin/evals/${made.id}/runs`, undefined, 201)).case_results[0]).toMatchObject({ passed: false });

    // Refused: duplicate case keys, an agent as the target, another org's team.
    await ws.api.refused("POST", "/api/admin/evals", 422, evalBody(team, target.version_id, `dup-${tag}`, [{ key: "a", input: "x", expected: "x" }, { key: "a", input: "y", expected: "y" }]));
    await ws.api.refused("POST", "/api/admin/evals", 422, { ...evalBody(team, target.version_id, `agent-${tag}`, [{ key: "a", input: "x", expected: "x" }]), target_type: "agent" });
    const acme = await apiAs("tenantAdmin");
    await acme.refused("POST", "/api/admin/evals", 400, evalBody(team, target.version_id, `theirs-${tag}`, [{ key: "a", input: "x", expected: "x" }]));
    // Another org's admin, a member or a builder can't reach it.
    for (const api of [acme, (await addPerson(ws.api, apiAs, "end_user", "Mia")).api, (await addPerson(ws.api, apiAs, "builder", "Bo")).api]) {
      const status = api === acme ? 404 : 403;
      await api.refused("GET", `/api/admin/evals/${made.id}`, status);
      await api.refused("POST", `/api/admin/evals/${made.id}/runs`, status);
      await api.refused("PATCH", `/api/admin/evals/${made.id}`, status, { name: "mine" });
      await api.refused("DELETE", `/api/admin/evals/${made.id}`, status);
      await api.refused("GET", `/api/admin/evals/runs/${run.id}`, status);
    }

    // Deleted: gone, with its runs.
    await ws.api.delete(`/api/admin/evals/${made.id}`, 204);
    await ws.api.refused("GET", `/api/admin/evals/${made.id}`, 404);
    await ws.api.refused("DELETE", `/api/admin/evals/${made.id}`, 404);
    expect((await ws.api.get<EvalDefinition[]>("/api/admin/evals")).map((d) => d.id)).not.toContain(made.id);
  });

  test("[LABS-002] learnings: made for one of the organization's people, listed, edited and deleted; never another organization's", async ({ pageAs, standins, apiAs }) => {
    const { ws, tag } = await setUp(standins, apiAs);
    const mia = await addPerson(ws.api, apiAs, "end_user", "Mia");

    // On the page: a learning for Mia, then deleted.
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/learnings"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Learnings", level: 1 })).toBeVisible();
    await page.getByLabel("User id (optional filter / owner)").fill(mia.id);
    await page.getByLabel("Content JSON").fill(JSON.stringify({ notes: `Prefers email ${tag}` }));
    await page.getByRole("button", { name: "Create learning" }).click();
    const row = page.locator("div").filter({ hasText: `Prefers email ${tag}` }).filter({ has: page.getByRole("button", { name: "Delete" }) }).last();
    await expect(row).toBeVisible({ timeout: 15_000 });
    // A learning needs someone it belongs to.
    await page.getByLabel("User id (optional filter / owner)").fill("");
    await page.getByRole("button", { name: "Create learning" }).click();
    await expect(page.getByText("A learning needs a user id.")).toBeVisible();
    await row.getByRole("button", { name: "Delete" }).click();
    await expect(row).toHaveCount(0);

    // Through the API: made, read, listed by person and type, edited.
    const made = await ws.api.post<Learning>("/api/admin/learnings", { learning_type: "user_profile", user_id: mia.id, content: { tone: `friendly ${tag}` } }, 201);
    expect(made).toMatchObject({ learning_type: "user_profile", content: { tone: `friendly ${tag}` } });
    expect(await ws.api.get<Learning>(`/api/admin/learnings/${made.learning_id}`)).toMatchObject({ learning_id: made.learning_id });
    const listed = await ws.api.get<{ data: Learning[]; meta: { total_count: number } }>(`/api/admin/learnings?user_id=${mia.id}&learning_type=user_profile`);
    expect(listed.data.map((l) => l.learning_id)).toEqual([made.learning_id]);
    expect(listed.meta.total_count).toBe(1);
    expect((await ws.api.patch<Learning>(`/api/admin/learnings/${made.learning_id}`, { content: { tone: `formal ${tag}` } })).content).toEqual({ tone: `formal ${tag}` });
    // Nobody's: refused.
    await ws.api.refused("POST", "/api/admin/learnings", 422, { learning_type: "user_profile", content: {} });

    // Another organization's admin neither sees nor changes it; members and builders don't reach learnings.
    const acme = await apiAs("tenantAdmin");
    expect((await acme.get<{ data: Learning[] }>("/api/admin/learnings?limit=500")).data.map((l) => l.learning_id)).not.toContain(made.learning_id);
    await acme.refused("GET", `/api/admin/learnings/${made.learning_id}`, 404);
    await acme.refused("PATCH", `/api/admin/learnings/${made.learning_id}`, 404, { content: { tone: "mine" } });
    await acme.refused("DELETE", `/api/admin/learnings/${made.learning_id}`, 404);
    await mia.api.refused("GET", "/api/admin/learnings", 403);
    await (await addPerson(ws.api, apiAs, "builder", "Bo")).api.refused("GET", "/api/admin/learnings", 403);

    await ws.api.delete(`/api/admin/learnings/${made.learning_id}`, 204);
    await ws.api.refused("GET", `/api/admin/learnings/${made.learning_id}`, 404);
  });

  test("[LABS-003] metrics count the organization's runs, and refresh", async ({ standins, apiAs }) => {
    const { ws, tag, team } = await setUp(standins, apiAs);
    type Metrics = { range_days: number; kpis: { runs: number; success_rate: number; unique_sessions: number }; daily: { runs: number }[] };
    const before = await ws.api.get<Metrics>("/api/admin/metrics?days=7");
    expect(before.range_days).toBe(7);
    for (const n of [1, 2]) expect((await runTeam(ws.api, team.id, `#reply Metric ${n} ${tag}`)).status).toBe(200);
    await expect
      .poll(async () => (await ws.api.post<Metrics>("/api/admin/metrics/refresh?days=7", undefined, 200)).kpis.runs, { timeout: 15_000 })
      .toBe(before.kpis.runs + 2);
    const after = await ws.api.get<Metrics>("/api/admin/metrics");
    expect(after).toMatchObject({ range_days: 30, kpis: expect.objectContaining({ success_rate: 1 }) });
    expect(after.daily.reduce((sum, day) => sum + day.runs, 0)).toBe(after.kpis.runs);
    await ws.api.refused("GET", "/api/admin/metrics?days=91", 422);
    // Another organization's runs aren't counted here, nor are these there; members get nothing.
    const acme = await apiAs("tenantAdmin");
    const acmeBefore = (await acme.get<Metrics>("/api/admin/metrics?days=7")).kpis.runs;
    await runTeam(ws.api, team.id, `#reply Metric 3 ${tag}`);
    expect((await acme.post<Metrics>("/api/admin/metrics/refresh?days=7", undefined, 200)).kpis.runs).toBe(acmeBefore);
    await (await addPerson(ws.api, apiAs, "end_user", "Mia")).api.refused("GET", "/api/admin/metrics", 403);
  });

  test("[LABS-004] pending approvals: listed for the organization's admins, approved or rejected once, never another organization's", async ({ standins, apiAs }) => {
    const { ws, tag, agent } = await setUp(standins, apiAs);
    const made = await ws.api.post<{ id: string; slug: string; name: string }>("/admin/teams", { slug: unique("team"), name: `Plans ${tag}`, member_config_ids: [agent.id], settings: { planning: true, requires_approval: true } }, 201);
    await ws.api.post(`/admin/teams/${made.id}/publish`, undefined, 200);
    const mia = await addPerson(ws.api, apiAs, "end_user", "Mia");
    await wing(ws.api, { members: [{ target_type: "team", config_id: made.id }], users: [mia.id] });
    const pause = async (word: string) => {
      const run = await runTeam(mia.api, made.id, `#tool submit_plan {"plan":"1. ${word} ${tag}"}`);
      expect(run.events.map((e) => e.event)).toContain("RunPaused");
      return (await ws.api.get<Approval[]>("/admin/approvals")).find((a) => JSON.stringify(a.redacted_arguments).includes(`${word} ${tag}`))!;
    };
    const yes = await pause("approve");
    const no = await pause("reject");
    expect(yes).toMatchObject({ tool_name: "submit_plan", status: "pending", session_id: expect.any(String) });

    // Not another organization's admin, a member or a builder.
    const acme = await apiAs("tenantAdmin");
    expect((await acme.get<Approval[]>("/admin/approvals")).map((a) => a.id)).not.toContain(yes.id);
    await acme.refused("POST", `/admin/approvals/${yes.id}/resolve`, 404, { approved: true });
    await mia.api.refused("POST", `/admin/approvals/${yes.id}/resolve`, 403, { approved: true });
    await (await addPerson(ws.api, apiAs, "builder", "Bo")).api.refused("GET", "/admin/approvals", 403);

    // Approved: the run goes on; rejected with a reason: it stops. Neither twice.
    expect(await ws.api.post<Approval>(`/admin/approvals/${yes.id}/resolve`, { approved: true }, 200)).toMatchObject({ status: "approved" });
    expect(await ws.api.post<Approval>(`/admin/approvals/${no.id}/resolve`, { approved: false, reason: `Not now ${tag}` }, 200)).toMatchObject({ status: "rejected" });
    for (const a of [yes, no]) await ws.api.refused("POST", `/admin/approvals/${a.id}/resolve`, 409, { approved: true });
    expect((await ws.api.get<Approval[]>("/admin/approvals")).map((a) => a.id)).not.toEqual(expect.arrayContaining([yes.id]));
    await expect.poll(async () => (await mia.api.get<{ status: string }>(`/api/sessions/${yes.session_id}`)).status, { timeout: 20_000 }).toBe("completed");
  });

  test("[LABS-005] the traces API lists the organization's runs with their spans, for its admins", async ({ standins, apiAs }) => {
    const { ws, tag, team } = await setUp(standins, apiAs);
    const mia = await addPerson(ws.api, apiAs, "end_user", "Mia");
    await wing(ws.api, { members: [{ target_type: "team", config_id: team.id }], users: [mia.id] });
    const sessionId = crypto.randomUUID();
    expect((await runTeam(mia.api, team.id, `#reply Traced ${tag}`, sessionId)).status).toBe(200);

    let trace: Trace | undefined;
    await expect
      .poll(async () => {
        trace = (await ws.api.get<Trace[]>(`/api/admin/traces?session_id=${sessionId}`))[0];
        return trace?.status;
      }, { timeout: 15_000 })
      .toBe("completed");
    expect(trace).toMatchObject({ session_id: sessionId, target_type: "team", target_id: team.id, user_id: mia.id });
    const detail = await ws.api.get<Trace & { input: unknown; output: unknown; spans: unknown[] }>(`/api/admin/traces/${trace!.id}`);
    expect(detail.spans).toHaveLength(trace!.span_count);
    expect(JSON.stringify(detail.output ?? detail.spans)).toContain(`Traced ${tag}`);
    expect((await ws.api.get<Trace[]>("/api/admin/traces?target_type=team&status=completed")).map((t) => t.id)).toContain(trace!.id);
    await ws.api.refused("GET", "/api/admin/traces?target_type=flow", 422);

    // Not another organization's admin; members read only their own (in the workspace's traces).
    const acme = await apiAs("tenantAdmin");
    expect((await acme.get<Trace[]>(`/api/admin/traces?session_id=${sessionId}`))).toEqual([]);
    await acme.refused("GET", `/api/admin/traces/${trace!.id}`, 404);
    await mia.api.refused("GET", "/api/admin/traces", 403);
    await mia.api.refused("GET", `/api/admin/traces/${trace!.id}`, 403);
  });
});
