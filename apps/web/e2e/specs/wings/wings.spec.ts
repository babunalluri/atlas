/** Wings: business roles with their teams, flows, tools, people and custom dashboards. */
import type { Page } from "@playwright/test";

import { ACCOUNTS } from "../../support/accounts";
import { Api } from "../../support/api";
import { echoTool, publishedAgent, publishedFlow, publishedTeam, unique, userIds, wing } from "../../support/build";
import { API_URL } from "../../support/env";
import { at, expect, expectRendered, pathOf, test } from "../../support/fixtures";

type WingDetail = {
  id: string;
  slug: string;
  name: string;
  status: string;
  intro: string;
  designation: string;
  department: { id: string; name: string } | null;
  members: { target_type: string; config_id: string; position: number }[];
  user_ids: string[];
};
type Dashboard = { id: string; version: number; html: string; name: string; allowed_targets: { type: string; id: string }[] };

function frameOf(page: Page, title: string) {
  return page.frameLocator(`iframe[title="${title}"]`);
}

/** Dashboard HTML that writes its findings into #out as JSON, under data-done. */
function probeDashboard(script: string): string {
  return `<!doctype html><html><body><pre id="out">waiting</pre><script>
(async () => {
  const out = {};
  try { ${script} } catch (error) { out.crash = String(error && error.message || error); }
  const el = document.getElementById("out");
  el.textContent = JSON.stringify(out);
  el.setAttribute("data-done", "1");
})();
</script></body></html>`;
}

async function readProbe(page: Page, title: string): Promise<Record<string, unknown>> {
  const out = frameOf(page, title).locator("#out[data-done]");
  await expect(out).toHaveCount(1, { timeout: 30_000 });
  return JSON.parse((await out.textContent()) ?? "{}") as Record<string, unknown>;
}

test.describe("building wings", () => {
  test("[WINGS-001] create, edit, duplicate and delete a wing in the admin app", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const page = await pageAs("tenantAdmin");
    const tag = unique("w").slice(-8);
    const name = `Sales Lead ${tag}`;

    await page.goto(at("/admin/wings"));
    await expectRendered(page);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name", { exact: true }).fill(name);
    await dialog.getByLabel("Designation").fill("Owns the pipeline");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toMatch(new RegExp(`^${at("/admin/wings/")}[0-9a-f-]{36}$`));
    const id = pathOf(page).split("/").pop()!;
    await expectRendered(page);
    let saved = await admin.get<WingDetail>(`/admin/wings/${id}`);
    expect(saved).toMatchObject({ name, designation: "Owns the pipeline", status: "draft", slug: `sales-lead-${tag}` });

    // Edit the profile: intro, status, a new department.
    await page.getByLabel(/Intro|Shown to people who hold this wing/).first().fill("Everything a sales lead uses.");
    await page.locator("#wing-status").selectOption("active");
    await page.getByRole("textbox", { name: "New department" }).fill(`Sales ${tag}`);
    await page.getByRole("textbox", { name: "New department" }).press("Enter");
    await expect(page.locator("#wing-department option:checked")).toHaveText(`Sales ${tag}`);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Saved", { exact: true }).first()).toBeVisible();
    saved = await admin.get<WingDetail>(`/admin/wings/${id}`);
    expect(saved).toMatchObject({ status: "active", intro: "Everything a sales lead uses.", department: { name: `Sales ${tag}` } });

    // Duplicate from the list: a draft copy, opened at once.
    await page.goto(at("/admin/wings"));
    await page.getByPlaceholder("Search wings…").fill(tag);
    await page.getByRole("button", { name: `Duplicate ${name}` }).click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).not.toBe(at(`/admin/wings/${id}`));
    await expect.poll(() => pathOf(page)).toMatch(new RegExp(`^${at("/admin/wings/")}[0-9a-f-]{36}$`));
    const copyId = pathOf(page).split("/").pop()!;
    const copy = await admin.get<WingDetail>(`/admin/wings/${copyId}`);
    expect(copy).toMatchObject({ name: `${name} (copy)`, status: "draft", intro: saved.intro, user_ids: [] });

    // Delete the copy from the list, after confirming.
    await page.goto(at("/admin/wings"));
    await page.getByPlaceholder("Search wings…").fill(tag);
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: `Delete ${name} (copy)` }).click();
    await expect(page.getByRole("button", { name: `Delete ${name} (copy)` })).toHaveCount(0);
    await admin.refused("GET", `/admin/wings/${copyId}`, 404);
    await admin.get(`/admin/wings/${id}`);
  });

  test("[WINGS-001] the API checks wings: slug shape and https avatars; builders build, others can't", async ({ apiAs }) => {
    const builder = await apiAs("builder");
    await builder.refused("POST", "/admin/wings", 422, { slug: "Bad Slug", name: "x" });
    await builder.refused("POST", "/admin/wings", 422, { slug: unique("w"), name: "x", avatar_url: "http://insecure.example/a.png" });
    const made = await wing(builder, { status: "draft" });
    await builder.patch(`/admin/wings/${made.id}`, { name: "Renamed by builder" });
    await builder.post(`/admin/wings/${made.id}/duplicate`, undefined, 201);
    for (const role of ["supportL1", "member"] as const) {
      const other = await apiAs(role);
      await other.refused("POST", "/admin/wings", 403, { slug: unique("w"), name: "x" });
      await other.refused("PATCH", `/admin/wings/${made.id}`, 403, { name: "nope" });
      await other.refused("DELETE", `/admin/wings/${made.id}`, 403);
    }
    await builder.delete(`/admin/wings/${made.id}`, 204);
  });

  test("[WINGS-002] assign teams, flows and tools, order them, and give people access", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id);
    const flow = await publishedFlow(admin, agent.id);
    const tool = await echoTool(admin);
    const made = await wing(admin, { status: "active" });
    const [memberId] = await userIds(admin, "member");

    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/wings/${made.id}`));
    await expectRendered(page);
    await page.getByRole("tab", { name: /^Teams & tools/ }).click();
    for (const [placeholder, item] of [["Choose a team…", team], ["Choose a flow…", flow], ["Choose a tool…", tool]] as const) {
      const box = page.getByPlaceholder(placeholder);
      await box.click();
      await box.fill(item.name);
      await page.getByRole("option", { name: item.name }).click();
    }
    await page.getByRole("button", { name: `Move ${tool.name} up` }).click();
    await page.getByRole("button", { name: "Save members" }).click();
    await expect(page.getByText("Saved", { exact: true }).first()).toBeVisible();
    let saved = await admin.get<WingDetail>(`/admin/wings/${made.id}`);
    expect([...saved.members].sort((a, b) => a.position - b.position).map((m) => m.config_id)).toEqual([team.id, tool.id, flow.id]);

    await page.getByRole("button", { name: `Remove ${flow.name}` }).click();
    await page.getByRole("button", { name: "Save members" }).click();
    await expect.poll(async () => (await admin.get<WingDetail>(`/admin/wings/${made.id}`)).members.length).toBe(2);

    // People: give a member access.
    await page.getByRole("tab", { name: /^People/ }).click();
    await page.getByRole("textbox", { name: "Search available users" }).fill(ACCOUNTS.member.email);
    await page.getByRole("checkbox", { name: `Select ${ACCOUNTS.member.name}` }).check();
    await page.getByRole("button", { name: /^Add 1$/ }).click();
    await page.getByRole("button", { name: "Save people" }).click();
    await expect(page.getByText("Saved", { exact: true }).first()).toBeVisible();
    saved = await admin.get<WingDetail>(`/admin/wings/${made.id}`);
    expect(saved.user_ids).toEqual([memberId]);

    // A department on the wing (also from the API).
    const department = await admin.post<{ id: string; name: string }>("/admin/departments", { name: unique("Dept") }, 201);
    await admin.patch(`/admin/wings/${made.id}`, { department_id: department.id });
    expect((await admin.get<WingDetail>(`/admin/wings/${made.id}`)).department).toEqual(department);
    await admin.patch(`/admin/wings/${made.id}`, { clear_department: true });
    expect((await admin.get<WingDetail>(`/admin/wings/${made.id}`)).department).toBeNull();
  });

  test("[WINGS-002] only admins choose who holds a wing; members must be this workspace's", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const builder = await apiAs("builder");
    const made = await wing(admin);
    const [memberId] = await userIds(admin, "member");
    await builder.refused("PUT", `/admin/wings/${made.id}/users`, 403, { user_ids: [memberId] });
    // Another organization's team can't be added.
    const otherAdmin = await apiAs("otherOrgAdmin");
    const otherAgent = await publishedAgent(otherAdmin);
    const otherTeam = await publishedTeam(otherAdmin, otherAgent.id);
    const response = await admin.raw("PUT", `/admin/wings/${made.id}/members`, { data: { members: [{ target_type: "team", config_id: otherTeam.id }] } });
    expect([400, 404]).toContain(response.status());
    // Builders don't get the People tab.
    const page = await pageAs("builder");
    await page.goto(at(`/admin/wings/${made.id}`));
    await expectRendered(page);
    await expect(page.getByRole("tab", { name: /^Teams & tools/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: /^People/ })).toHaveCount(0);
  });
});

test.describe("members and their wings", () => {
  test("[WINGS-003] members see only active wings assigned to them, with only published items", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id);
    const draftTeam = await admin.post<{ id: string; name: string }>("/admin/teams", { slug: unique("draft-team"), name: `Draft ${unique("t").slice(-6)}`, member_config_ids: [agent.id] }, 201);
    const [memberId] = await userIds(admin, "member");
    const mine = await wing(admin, { name: `Mine ${unique("w").slice(-6)}`, designation: "My role", members: [{ target_type: "team", config_id: team.id }, { target_type: "team", config_id: draftTeam.id }], users: [memberId] });
    const notMine = await wing(admin, { name: `Not mine ${unique("w").slice(-6)}` });
    const asleep = await wing(admin, { name: `Asleep ${unique("w").slice(-6)}`, status: "draft", users: [memberId] });

    const member = await apiAs("member");
    const available = await member.get<{ id: string; members: { slug: string }[] }[]>("/api/wings/available");
    const ids = available.map((w) => w.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(notMine.id);
    expect(ids).not.toContain(asleep.id);
    expect(available.find((w) => w.id === mine.id)!.members.map((m) => m.slug)).toEqual([team.slug]);

    const page = await pageAs("member");
    await page.goto(at("/t/acme/chat"));
    const yours = page.getByRole("region", { name: "Your wings" });
    await expect(yours.getByText(mine.name)).toBeVisible();
    await expect(yours.getByText(notMine.name)).toHaveCount(0);
    await expect(yours.getByText(asleep.name)).toHaveCount(0);
    await yours.getByText(mine.name).click();
    await expect.poll(() => pathOf(page)).toBe(at(`/t/acme/wings/${mine.id}`));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: mine.name })).toBeVisible();
    await expect(page.getByText("My role")).toBeVisible();
    // No dashboards: the wing's teams to open.
    await page.getByRole("link", { name: new RegExp(team.name) }).click();
    await expect.poll(() => pathOf(page)).toBe(at(`/t/acme/teams/${team.slug}`));
  });

  test("[WINGS-009] a member can't open a wing or dashboard that isn't theirs, in the app or the API", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tool = await echoTool(admin);
    const [memberId] = await userIds(admin, "member");
    const theirs = await wing(admin, { members: [{ target_type: "tool", config_id: tool.id }], users: [memberId] });
    const dashboard = await admin.post<Dashboard>(`/admin/wings/${theirs.id}/dashboards`, { name: "Private board", html: "<p>secret board</p>", allowed_targets: [{ type: "tool", id: tool.id }] }, 201);
    const call = { function: tool.fn, arguments: { q: "x" } };

    // The member it's assigned to can.
    const member = await apiAs("member");
    await member.get(`/api/wings/${theirs.id}/dashboards`);
    await member.get(`/api/wings/${theirs.id}/dashboards/${dashboard.id}`);
    await member.post(`/api/wings/${theirs.id}/dashboards/${dashboard.id}/tools/${tool.id}/call`, call, 200);

    // Someone else in the organization, and someone from another organization, get "not found".
    for (const role of ["member2", "otherOrgMember", "otherOrgAdmin"] as const) {
      const other = await apiAs(role);
      await other.refused("GET", `/api/wings/${theirs.id}/dashboards`, 404);
      await other.refused("GET", `/api/wings/${theirs.id}/dashboards/${dashboard.id}`, 404);
      await other.refused("POST", `/api/wings/${theirs.id}/dashboards/${dashboard.id}/tools/${tool.id}/call`, 404, call);
      await other.refused("GET", `/v1/wings/${theirs.id}`, 404);
      await other.refused("POST", `/v1/wings/${theirs.id}/tools/${tool.id}/call`, 404, call);
      await other.refused("GET", `/admin/wings/${theirs.id}/dashboards/${dashboard.id}`, role === "otherOrgAdmin" ? 404 : 403);
    }
    const page = await pageAs("member2");
    await page.goto(at(`/t/acme/wings/${theirs.id}`));
    await expect(page.getByText("This wing isn't available")).toBeVisible();
    await expect(page.locator("iframe")).toHaveCount(0);

    // A wing put to sleep closes for its own member too.
    await admin.patch(`/admin/wings/${theirs.id}`, { status: "inactive" });
    await member.refused("GET", `/api/wings/${theirs.id}/dashboards/${dashboard.id}`, 404);
    await member.refused("POST", `/api/wings/${theirs.id}/dashboards/${dashboard.id}/tools/${tool.id}/call`, 404, call);
    // Access revoked: closed again.
    await admin.patch(`/admin/wings/${theirs.id}`, { status: "active" });
    await member.get(`/api/wings/${theirs.id}/dashboards`);
    await admin.put(`/admin/wings/${theirs.id}/users`, { user_ids: [] });
    await member.refused("GET", `/api/wings/${theirs.id}/dashboards`, 404);
  });
});

test.describe("dashboards", () => {
  test("[WINGS-004] a builder makes a dashboard in HTML with Atlas's React; members see it sandboxed", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const [memberId] = await userIds(admin, "member");
    const made = await wing(admin, { users: [memberId] });

    const page = await pageAs("builder");
    await page.goto(`${at(`/admin/wings/${made.id}`)}?tab=dashboards`);
    await expectRendered(page);
    await page.getByRole("link", { name: "New dashboard" }).click();
    await expect.poll(() => pathOf(page)).toBe(at(`/admin/wings/${made.id}/dashboards/new`));
    // The starter loads React from Atlas and shows the wing's name in the preview.
    await expect(page.locator("#dash-html")).toHaveValue(/<script src="\/vendor\/react\.js"><\/script>/);
    await expect(frameOf(page, "Preview").getByRole("heading", { name: made.name })).toBeVisible();

    const html = `<!doctype html><html><head><script src="/vendor/react.js"></script></head><body><div id="root"></div><script>
      const h = React.createElement;
      function App() {
        const [ctx, setCtx] = React.useState(null);
        React.useEffect(() => { atlas.context().then(setCtx); }, []);
        return h("main", null, h("h1", null, "Pipeline board"), h("p", { id: "who" }, ctx ? ctx.wing.name + " / " + ctx.dashboard.name : "…"), h("p", { id: "react" }, "React " + React.version));
      }
      ReactDOM.createRoot(document.getElementById("root")).render(h(App));
    </script></body></html>`;
    await page.locator("#dash-name").fill("Pipeline");
    await page.locator("#dash-html").fill(html);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toMatch(new RegExp(`^${at(`/admin/wings/${made.id}/dashboards/`)}[0-9a-f-]{36}$`));
    await expectRendered(page);
    await expect(page.getByText("v1", { exact: true })).toBeVisible();

    const member = await pageAs("member");
    await member.goto(at(`/t/acme/wings/${made.id}`));
    await expectRendered(member);
    const frame = frameOf(member, "Pipeline");
    await expect(frame.getByRole("heading", { name: "Pipeline board" })).toBeVisible();
    await expect(frame.locator("#who")).toHaveText(`${made.name} / Pipeline`);
    await expect(frame.locator("#react")).toHaveText(/^React 19\./);
    const iframe = member.locator('iframe[title="Pipeline"]');
    await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
    await expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer");

    // A second dashboard shows as a tab.
    await admin.post(`/admin/wings/${made.id}/dashboards`, { name: "Second", html: "<p id='two'>second board</p>" }, 201);
    await member.reload();
    await member.getByRole("tab", { name: "Second" }).click();
    await expect(frameOf(member, "Second").locator("#two")).toHaveText("second board");
    await expect.poll(() => new URL(member.url()).searchParams.get("d")).toBeTruthy();
  });

  test("[WINGS-005] every save is a version; an old one can be viewed and restored", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const made = await wing(admin);
    const first = "<p id='v'>first edition</p>";
    const created = await admin.post<Dashboard>(`/admin/wings/${made.id}/dashboards`, { name: "Board", html: first }, 201);
    expect(created.version).toBe(1);

    const page = await pageAs("builder");
    await page.goto(at(`/admin/wings/${made.id}/dashboards/${created.id}`));
    await expectRendered(page);
    await expect(page.getByRole("button", { name: "Save new version" })).toBeDisabled();
    await page.locator("#dash-html").fill("<p id='v'>second edition</p>");
    await page.getByRole("button", { name: "Save new version" }).click();
    await expect(page.getByText("v2", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Versions" }).click();
    const history = page.getByRole("dialog", { name: /Version history/ });
    await expect(history.getByText("current")).toHaveCount(1);
    const items = history.getByRole("listitem");
    await expect(items).toHaveCount(2);
    const v1 = items.filter({ hasText: /v1|Version 1|^1/ }).filter({ has: page.getByRole("button", { name: "Restore" }) });
    await v1.getByRole("button", { name: "View" }).click();
    await expect(history.getByRole("textbox", { name: "HTML of version 1" })).toHaveValue(first);
    // Restoring asks first; saying no changes nothing.
    const asked: string[] = [];
    page.once("dialog", (d) => {
      asked.push(d.message());
      void d.dismiss();
    });
    await v1.getByRole("button", { name: "Restore" }).click();
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]).toContain("Bring back version 1?");
    expect((await admin.get<Dashboard>(`/admin/wings/${made.id}/dashboards/${created.id}`)).version).toBe(2);
    page.once("dialog", (d) => void d.accept());
    await v1.getByRole("button", { name: "Restore" }).click();
    await expect(page.getByText("Restored as version 3.")).toBeVisible();
    await expect(page.locator("#dash-html")).toHaveValue(first);

    const versions = await admin.get<{ id: string; version: number }[]>(`/admin/wings/${made.id}/dashboards/${created.id}/versions`);
    expect(versions.map((v) => v.version).sort()).toEqual([1, 2, 3]);
    const now = await admin.get<Dashboard>(`/admin/wings/${made.id}/dashboards/${created.id}`);
    expect(now).toMatchObject({ version: 3, html: first });
    const one = versions.find((v) => v.version === 1)!;
    expect((await admin.get<{ html: string }>(`/admin/wings/${made.id}/dashboards/${created.id}/versions/${one.id}`)).html).toBe(first);
    await admin.refused("POST", `/admin/wings/${made.id}/dashboards/${created.id}/versions/00000000-0000-4000-8000-000000000000/restore`, 404);
    // Deleting the dashboard deletes its versions.
    await admin.delete(`/admin/wings/${made.id}/dashboards/${created.id}`, 204);
    await admin.refused("GET", `/admin/wings/${made.id}/dashboards/${created.id}/versions`, 404);
  });

  test("[WINGS-006] a dashboard runs a team, a flow and an agent, and calls a tool, through the bridge", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id);
    const flow = await publishedFlow(admin, agent.id);
    const tool = await echoTool(admin);
    const otherTeam = await publishedTeam(admin, agent.id, "Not Allowed");
    const [memberId] = await userIds(admin, "member");
    const made = await wing(admin, {
      members: [
        { target_type: "team", config_id: team.id },
        { target_type: "workflow", config_id: flow.id },
        { target_type: "tool", config_id: tool.id },
        { target_type: "team", config_id: otherTeam.id },
      ],
      users: [memberId],
    });
    const html = probeDashboard(`
      const ctx = await atlas.context();
      out.targets = ctx.targets.map((t) => t.type + ":" + t.slug).sort();
      out.team = (await atlas.runTeam(${JSON.stringify(team.slug)}, "#reply team said yes")).content;
      out.flow = (await atlas.runWorkflow(${JSON.stringify(flow.slug)}, "#reply flow said yes")).content;
      out.agent = (await atlas.runAgent(${JSON.stringify(agent.slug)}, "#reply agent said yes")).content;
      const called = await atlas.callTool(${JSON.stringify(tool.slug)}, ${JSON.stringify(tool.fn)}, { q: "tool said yes" });
      out.tool = JSON.parse(called.body).query.q;
      out.described = (await atlas.describeTool(${JSON.stringify(tool.slug)})).functions.map((f) => f.name);
      try { await atlas.runTeam(${JSON.stringify(otherTeam.slug)}, "hi"); out.other = "ran"; } catch (e) { out.other = e.message; }
    `);
    await admin.post(`/admin/wings/${made.id}/dashboards`, {
      name: "Bridge board",
      html,
      allowed_targets: [
        { type: "team", id: team.id },
        { type: "workflow", id: flow.id },
        { type: "agent", id: agent.id },
        { type: "tool", id: tool.id },
      ],
    }, 201);

    const page = await pageAs("member");
    await page.goto(at(`/t/acme/wings/${made.id}`));
    const result = await readProbe(page, "Bridge board");
    expect(result.crash).toBeUndefined();
    expect(result).toMatchObject({
      targets: [`agent:${agent.slug}`, `team:${team.slug}`, `tool:${tool.slug}`, `workflow:${flow.slug}`].sort(),
      team: "team said yes",
      flow: "flow said yes",
      agent: "agent said yes",
      tool: "tool said yes",
      described: [tool.fn],
    });
    expect(String(result.other)).toContain("may not use");
  });

  test("[WINGS-007] a dashboard can't reach the network, Atlas's page or storage, or open dialogs and windows", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const [memberId] = await userIds(admin, "member");
    const made = await wing(admin, { users: [memberId] });
    const html = probeDashboard(`
      const blocked = [];
      document.addEventListener("securitypolicyviolation", (e) => blocked.push(e.violatedDirective.split(" ")[0]));
      async function tries(label, fn) { try { const r = await fn(); out[label] = r === undefined ? "undefined" : r; } catch (e) { out[label] = "refused"; } }
      await tries("fetchOutside", async () => (await fetch("https://api.e2e.example/api/echo")).status);
      await tries("fetchAtlasApi", async () => (await fetch(${JSON.stringify(`${API_URL}/admin/workspace`)})).status);
      await tries("xhr", () => new Promise((ok, no) => { const x = new XMLHttpRequest(); x.onload = () => ok(x.status); x.onerror = () => no(new Error("x")); x.open("GET", "https://api.e2e.example/"); x.send(); }));
      await tries("socket", () => new Promise((ok, no) => { const s = new WebSocket("wss://api.e2e.example/"); s.onopen = () => ok("open"); s.onerror = () => no(new Error("x")); }));
      await tries("beacon", () => navigator.sendBeacon("https://api.e2e.example/b", "x") ? "sent" : "refused");
      await tries("parentDom", () => window.parent.document.title);
      await tries("topNavigate", () => { window.top.location.href = "https://api.e2e.example/"; return "navigated"; });
      await tries("storage", () => window.localStorage.getItem("atlas.session") ?? "readable");
      await tries("cookies", () => document.cookie || "empty");
      await tries("popup", () => (window.open("https://api.e2e.example/") ? "opened" : "refused"));
      await tries("alert", () => { window.alert("hi"); return "no dialog"; });
      await tries("confirm", () => String(window.confirm("hi")));
      await tries("otherAtlasScript", () => new Promise((ok) => { const s = document.createElement("script"); s.src = ${JSON.stringify("/assets/does-not-matter.js")}; s.onload = () => ok("loaded"); s.onerror = () => ok("refused"); document.head.appendChild(s); }));
      await tries("frame", () => new Promise((ok) => { const f = document.createElement("iframe"); f.src = "https://api.e2e.example/"; f.onload = () => ok("loaded"); document.body.appendChild(f); setTimeout(() => ok("refused"), 1500); }));
      await new Promise((r) => setTimeout(r, 300));
      out.violations = [...new Set(blocked)].sort();
    `);
    await admin.post(`/admin/wings/${made.id}/dashboards`, { name: "Escape board", html }, 201);

    const page = await pageAs("member");
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      void dialog.dismiss();
    });
    const popups: string[] = [];
    page.context().on("page", (p) => popups.push(p.url()));
    // A beacon or a nested frame "succeeds" from inside (it was queued, the frame
    // loaded an error page); what counts is that the browser never asked for them.
    const asked: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).hostname.endsWith("e2e.example")) asked.push(`${r.method()} ${r.url()}`);
    });
    await page.goto(at(`/t/acme/wings/${made.id}`));
    const result = await readProbe(page, "Escape board");
    expect(result).toMatchObject({
      fetchOutside: "refused",
      fetchAtlasApi: "refused",
      xhr: "refused",
      socket: "refused",
      parentDom: "refused",
      topNavigate: "refused",
      storage: "refused",
      cookies: "refused",
      popup: "refused",
      otherAtlasScript: "refused",
    });
    expect(["no dialog", "false"]).toContain(result.alert === "no dialog" ? "no dialog" : result.alert);
    expect(result.confirm).toBe("false");
    expect(result.violations).toEqual(expect.arrayContaining(["connect-src", "script-src-elem", "frame-src"]));
    expect(dialogs).toEqual([]);
    expect(popups).toEqual([]);
    expect(asked).toEqual([]);
    expect(pathOf(page)).toBe(at(`/t/acme/wings/${made.id}`));
  });
});

test.describe("the Wing API", () => {
  test("[WINGS-008] with an API key: list wings, read one, describe and call a tool, run a team and a flow", async ({ apiAs, request }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id);
    const flow = await publishedFlow(admin, agent.id);
    const tool = await echoTool(admin);
    const draft = await admin.post<{ id: string; slug: string }>("/admin/teams", { slug: unique("draft"), name: "Draft team", member_config_ids: [agent.id] }, 201);
    const hidden = await echoTool(admin, "Not In Wing");
    const made = await wing(admin, {
      designation: "API role",
      members: [
        { target_type: "team", config_id: team.id },
        { target_type: "workflow", config_id: flow.id },
        { target_type: "tool", config_id: tool.id },
        { target_type: "team", config_id: draft.id },
      ],
    });
    const created = await admin.post<{ key: string; id: string }>("/admin/api-keys", { kind: "personal", description: unique("wing key"), role: "tenant_admin" }, 201);
    expect(created.key).toMatch(/^agno_pat_/);
    const key = new Api(request, created.key);

    type WingOut = { id: string; slug: string; name: string; designation: string; status: string; teams: { slug: string }[]; workflows: { slug: string }[]; tools: { slug: string }[] };
    const listed = await key.get<WingOut[]>("/v1/wings");
    const mine = listed.find((w) => w.id === made.id)!;
    expect(mine).toMatchObject({ slug: made.slug, designation: "API role", status: "active" });
    expect(mine.teams.map((t) => t.slug)).toEqual([team.slug]);
    expect(mine.workflows.map((w) => w.slug)).toEqual([flow.slug]);
    expect(mine.tools.map((t) => t.slug)).toEqual([tool.slug]);
    expect((await key.get<WingOut>(`/v1/wings/${made.slug}`)).id).toBe(made.id);
    expect((await key.get<WingOut>(`/v1/wings/${made.id}`)).slug).toBe(made.slug);

    const described = await key.get<{ functions: { name: string; requires_approval: boolean }[] }>(`/v1/wings/${made.slug}/tools/${tool.slug}`);
    expect(described.functions).toEqual([expect.objectContaining({ name: tool.fn, requires_approval: false })]);
    const called = await key.post<{ ok: boolean; result: { status: number; body: string } }>(`/v1/wings/${made.slug}/tools/${tool.slug}/call`, { function: tool.fn, arguments: { q: "from the api" } }, 200);
    expect(called.ok).toBe(true);
    expect(JSON.parse(called.result.body).query).toEqual({ q: "from the api" });
    await key.refused("POST", `/v1/wings/${made.slug}/tools/${tool.slug}/call`, 404, { function: "no_such_function", arguments: {} });
    await key.refused("POST", `/v1/wings/${made.slug}/tools/${hidden.slug}/call`, 403, { function: hidden.fn, arguments: { q: "x" } });

    type Run = { session_id: string; status: string; content: string; error: string | null };
    const teamRun = await key.post<Run>(`/v1/wings/${made.slug}/teams/${team.slug}/runs`, { message: "#reply the team answered" }, 200);
    expect(teamRun).toMatchObject({ status: "completed", content: "the team answered", error: null });
    expect(teamRun.session_id).toBeTruthy();
    const flowRun = await key.post<Run>(`/v1/wings/${made.slug}/workflows/${flow.slug}/runs`, { message: "#reply the flow answered" }, 200);
    expect(flowRun).toMatchObject({ status: "completed", content: "the flow answered" });
    // A team that isn't published, or isn't in the wing, doesn't run.
    await key.refused("POST", `/v1/wings/${made.slug}/teams/${draft.slug}/runs`, 404, { message: "hi" });
    await key.refused("POST", `/v1/wings/${made.slug}/teams/${flow.slug}/runs`, 404, { message: "hi" });

    // No key, a made-up key, a revoked key: refused.
    expect((await request.get(`${API_URL}/v1/wings`)).status()).toBe(401);
    await new Api(request, "agno_pat_not-a-real-key-at-all").refused("GET", "/v1/wings", 401);
    await admin.raw("DELETE", `/admin/api-keys/${created.id}`);
    await key.refused("GET", "/v1/wings", 401);
  });

  test("[WINGS-008] a member's key reaches only the member's wings", async ({ apiAs, request }) => {
    const admin = await apiAs("tenantAdmin");
    const tool = await echoTool(admin);
    const [memberId] = await userIds(admin, "member");
    const theirs = await wing(admin, { members: [{ target_type: "tool", config_id: tool.id }], users: [memberId] });
    const notTheirs = await wing(admin, { members: [{ target_type: "tool", config_id: tool.id }] });
    const member = await apiAs("member");
    const created = await member.post<{ key: string }>("/admin/api-keys", { kind: "personal", description: unique("member key") }, [201, 403]);
    // Members may not make keys; their sign-in token is the same reach.
    const who = created && "key" in created ? new Api(request, created.key) : member;
    const listed = (await who.get<{ id: string }[]>("/v1/wings")).map((w) => w.id);
    expect(listed).toContain(theirs.id);
    expect(listed).not.toContain(notTheirs.id);
    await who.post(`/v1/wings/${theirs.id}/tools/${tool.slug}/call`, { function: tool.fn, arguments: { q: "mine" } }, 200);
    await who.refused("POST", `/v1/wings/${notTheirs.id}/tools/${tool.slug}/call`, 404, { function: tool.fn, arguments: { q: "x" } });
  });
});
