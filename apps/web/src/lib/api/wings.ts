/**
 * Wings: the layer above teams and workflows. Admin CRUD, members, user
 * access, custom HTML dashboards with versions, and the end-user calls a
 * dashboard makes through its bridge.
 */
import { agentOsUrl, apiFetch, ApiError } from "@/lib/agentos/client";
import { unpackAccessContext } from "@/lib/auth/access-context";
import { devTenantHeaders } from "@/lib/auth/token";
import { randomUuid } from "@/lib/random-uuid";

export type WingStatus = "draft" | "active" | "inactive";
export type WingMemberType = "team" | "workflow" | "tool";
export type DashboardTargetType = "team" | "workflow" | "agent" | "tool";

export const DASHBOARD_ICONS = [
  "dashboard",
  "grid",
  "bar-chart",
  "line-chart",
  "pie-chart",
  "network",
  "trending",
  "gauge",
  "activity",
  "target",
] as const;
export type DashboardIcon = (typeof DASHBOARD_ICONS)[number];

export interface WingKpi {
  name: string;
  description: string;
  criteria: string;
}

export interface Department {
  id: string;
  name: string;
}

export interface WingSummary {
  id: string;
  slug: string;
  name: string;
  designation: string;
  intro: string;
  department: Department | null;
  category: string | null;
  avatarUrl: string | null;
  status: WingStatus;
  kpis: WingKpi[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  memberCount: number;
  userCount: number;
}

export interface WingMember {
  targetType: WingMemberType;
  configId: string;
  slug: string;
  name: string;
  description: string | null;
  published: boolean;
  position: number;
}

export interface WingDetail extends WingSummary {
  members: WingMember[];
  userIds: string[];
}

export interface WingList {
  items: WingSummary[];
  counts: Record<string, number>;
}

export interface WingInput {
  slug?: string;
  name: string;
  designation: string;
  intro: string;
  departmentId: string | null;
  category: string | null;
  avatarUrl: string | null;
  status: WingStatus;
  kpis: WingKpi[];
}

export interface DashboardTarget {
  type: DashboardTargetType;
  id: string;
  slug: string;
  name: string;
  published: boolean;
}

export interface DashboardSummary {
  id: string;
  wingId: string;
  name: string;
  icon: DashboardIcon;
  version: number;
  sizeBytes: number;
  position: number;
  updatedBy: string;
  updatedAt: string;
}

export interface Dashboard extends DashboardSummary {
  html: string;
  allowedTargets: DashboardTarget[];
}

export interface DashboardVersion {
  id: string;
  version: number;
  name: string;
  icon: DashboardIcon;
  sizeBytes: number;
  createdBy: string;
  createdAt: string;
}

export interface DashboardVersionDetail extends DashboardVersion {
  html: string;
}

export interface DashboardInput {
  name: string;
  icon: DashboardIcon;
  html: string;
  allowedTargets: Array<{ type: DashboardTargetType; id: string }>;
}

export interface AvailableWing {
  id: string;
  slug: string;
  name: string;
  designation: string;
  intro: string;
  avatarUrl: string | null;
  members: Array<{
    type: WingMemberType;
    slug: string;
    name: string;
    description: string;
  }>;
}

export interface WingRunResult {
  sessionId: string;
  runId: string | null;
  status: "completed" | "paused" | "cancelled" | "error";
  content: string;
  error: string | null;
  approvalIds: string[];
}

/* ---- wire shapes ------------------------------------------------------- */

type Raw = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function mapWing(raw: Raw): WingSummary {
  const department = raw.department as Raw | null | undefined;
  return {
    id: str(raw.id),
    slug: str(raw.slug),
    name: str(raw.name),
    designation: str(raw.designation),
    intro: str(raw.intro),
    department: department
      ? { id: str(department.id), name: str(department.name) }
      : null,
    category: nullableStr(raw.category),
    avatarUrl: nullableStr(raw.avatar_url),
    status: (str(raw.status) || "draft") as WingStatus,
    kpis: Array.isArray(raw.kpis)
      ? (raw.kpis as Raw[]).map((kpi) => ({
          name: str(kpi.name),
          description: str(kpi.description),
          criteria: str(kpi.criteria),
        }))
      : [],
    createdBy: str(raw.created_by),
    createdAt: str(raw.created_at),
    updatedAt: str(raw.updated_at),
    memberCount: Number(raw.member_count ?? 0),
    userCount: Number(raw.user_count ?? 0),
  };
}

export function mapWingDetail(raw: Raw): WingDetail {
  return {
    ...mapWing(raw),
    members: Array.isArray(raw.members)
      ? (raw.members as Raw[]).map((member) => ({
          targetType: str(member.target_type) as WingMemberType,
          configId: str(member.config_id),
          slug: str(member.slug),
          name: str(member.name),
          description: nullableStr(member.description),
          published: Boolean(member.published),
          position: Number(member.position ?? 0),
        }))
      : [],
    userIds: Array.isArray(raw.user_ids) ? (raw.user_ids as string[]) : [],
  };
}

function mapTarget(raw: Raw): DashboardTarget {
  return {
    type: str(raw.type) as DashboardTargetType,
    id: str(raw.id),
    slug: str(raw.slug),
    name: str(raw.name),
    published: raw.published === undefined ? true : Boolean(raw.published),
  };
}

function mapDashboardSummary(raw: Raw): DashboardSummary {
  return {
    id: str(raw.id),
    wingId: str(raw.wing_id),
    name: str(raw.name),
    icon: (str(raw.icon) || "dashboard") as DashboardIcon,
    version: Number(raw.version ?? 1),
    sizeBytes: Number(raw.size_bytes ?? 0),
    position: Number(raw.position ?? 0),
    updatedBy: str(raw.updated_by),
    updatedAt: str(raw.updated_at),
  };
}

export function mapDashboard(raw: Raw): Dashboard {
  return {
    ...mapDashboardSummary(raw),
    html: str(raw.html),
    allowedTargets: Array.isArray(raw.allowed_targets)
      ? (raw.allowed_targets as Raw[]).map(mapTarget)
      : [],
  };
}

function mapVersion(raw: Raw): DashboardVersion {
  return {
    id: str(raw.id),
    version: Number(raw.version ?? 1),
    name: str(raw.name),
    icon: (str(raw.icon) || "dashboard") as DashboardIcon,
    sizeBytes: Number(raw.size_bytes ?? 0),
    createdBy: str(raw.created_by),
    createdAt: str(raw.created_at),
  };
}

function wingBody(input: Partial<WingInput>, forCreate: boolean): Raw {
  const body: Raw = {};
  if (forCreate && input.slug !== undefined) body.slug = input.slug;
  if (input.name !== undefined) body.name = input.name;
  if (input.designation !== undefined) body.designation = input.designation;
  if (input.intro !== undefined) body.intro = input.intro;
  if (input.departmentId !== undefined) {
    if (input.departmentId) body.department_id = input.departmentId;
    else if (!forCreate) body.clear_department = true;
  }
  if (input.category !== undefined) body.category = input.category || null;
  if (input.avatarUrl !== undefined) body.avatar_url = input.avatarUrl || null;
  if (input.status !== undefined) body.status = input.status;
  if (input.kpis !== undefined) body.kpis = input.kpis;
  return body;
}

function dashboardBody(input: Partial<DashboardInput>): Raw {
  const body: Raw = {};
  if (input.name !== undefined) body.name = input.name;
  if (input.icon !== undefined) body.icon = input.icon;
  if (input.html !== undefined) body.html = input.html;
  if (input.allowedTargets !== undefined) {
    body.allowed_targets = input.allowedTargets.map((t) => ({
      type: t.type,
      id: t.id,
    }));
  }
  return body;
}

const seg = encodeURIComponent;

/* ---- admin: wings ------------------------------------------------------ */

export async function listWings(
  accessToken: string,
  filters: { q?: string; status?: WingStatus | "all"; departmentId?: string } = {},
): Promise<WingList> {
  const params = new URLSearchParams();
  if (filters.q?.trim()) params.set("q", filters.q.trim());
  if (filters.status && filters.status !== "all") params.set("status", filters.status);
  if (filters.departmentId) params.set("department_id", filters.departmentId);
  const query = params.toString();
  const raw = await apiFetch<{ items: Raw[]; counts: Record<string, number> }>(
    `/admin/wings${query ? `?${query}` : ""}`,
    { accessToken },
  );
  return { items: raw.items.map(mapWing), counts: raw.counts ?? {} };
}

export async function getWing(accessToken: string, wingId: string): Promise<WingDetail> {
  return mapWingDetail(await apiFetch<Raw>(`/admin/wings/${seg(wingId)}`, { accessToken }));
}

export async function createWing(accessToken: string, input: WingInput): Promise<WingDetail> {
  return mapWingDetail(
    await apiFetch<Raw>("/admin/wings", {
      accessToken,
      method: "POST",
      body: wingBody(input, true),
    }),
  );
}

export async function updateWing(
  accessToken: string,
  wingId: string,
  input: Partial<WingInput>,
): Promise<WingDetail> {
  return mapWingDetail(
    await apiFetch<Raw>(`/admin/wings/${seg(wingId)}`, {
      accessToken,
      method: "PATCH",
      body: wingBody(input, false),
    }),
  );
}

export async function duplicateWing(accessToken: string, wingId: string): Promise<WingDetail> {
  return mapWingDetail(
    await apiFetch<Raw>(`/admin/wings/${seg(wingId)}/duplicate`, {
      accessToken,
      method: "POST",
    }),
  );
}

export async function deleteWing(accessToken: string, wingId: string): Promise<void> {
  await apiFetch<void>(`/admin/wings/${seg(wingId)}`, { accessToken, method: "DELETE" });
}

export async function setWingMembers(
  accessToken: string,
  wingId: string,
  members: Array<{ targetType: WingMemberType; configId: string }>,
): Promise<WingDetail> {
  return mapWingDetail(
    await apiFetch<Raw>(`/admin/wings/${seg(wingId)}/members`, {
      accessToken,
      method: "PUT",
      body: {
        members: members.map((m) => ({ target_type: m.targetType, config_id: m.configId })),
      },
    }),
  );
}

export async function setWingUsers(
  accessToken: string,
  wingId: string,
  userIds: string[],
): Promise<WingDetail> {
  return mapWingDetail(
    await apiFetch<Raw>(`/admin/wings/${seg(wingId)}/users`, {
      accessToken,
      method: "PUT",
      body: { user_ids: userIds },
    }),
  );
}

/* ---- admin: departments ------------------------------------------------- */

export async function listDepartments(accessToken: string): Promise<Department[]> {
  const rows = await apiFetch<Raw[]>("/admin/departments", { accessToken });
  return rows.map((row) => ({ id: str(row.id), name: str(row.name) }));
}

export async function createDepartment(accessToken: string, name: string): Promise<Department> {
  const row = await apiFetch<Raw>("/admin/departments", {
    accessToken,
    method: "POST",
    body: { name },
  });
  return { id: str(row.id), name: str(row.name) };
}

export async function deleteDepartment(accessToken: string, departmentId: string): Promise<void> {
  await apiFetch<void>(`/admin/departments/${seg(departmentId)}`, {
    accessToken,
    method: "DELETE",
  });
}

/* ---- admin: dashboards --------------------------------------------------- */

export async function listDashboardTargetOptions(
  accessToken: string,
  wingId: string,
): Promise<DashboardTarget[]> {
  const rows = await apiFetch<Raw[]>(`/admin/wings/${seg(wingId)}/dashboard-targets`, {
    accessToken,
  });
  return rows.map(mapTarget);
}

export async function listWingDashboards(
  accessToken: string,
  wingId: string,
): Promise<DashboardSummary[]> {
  const rows = await apiFetch<Raw[]>(`/admin/wings/${seg(wingId)}/dashboards`, { accessToken });
  return rows.map(mapDashboardSummary);
}

export async function getWingDashboard(
  accessToken: string,
  wingId: string,
  dashboardId: string,
): Promise<Dashboard> {
  return mapDashboard(
    await apiFetch<Raw>(`/admin/wings/${seg(wingId)}/dashboards/${seg(dashboardId)}`, {
      accessToken,
    }),
  );
}

export async function createWingDashboard(
  accessToken: string,
  wingId: string,
  input: DashboardInput,
): Promise<Dashboard> {
  return mapDashboard(
    await apiFetch<Raw>(`/admin/wings/${seg(wingId)}/dashboards`, {
      accessToken,
      method: "POST",
      body: dashboardBody(input),
    }),
  );
}

export async function updateWingDashboard(
  accessToken: string,
  wingId: string,
  dashboardId: string,
  input: Partial<DashboardInput>,
): Promise<Dashboard> {
  return mapDashboard(
    await apiFetch<Raw>(`/admin/wings/${seg(wingId)}/dashboards/${seg(dashboardId)}`, {
      accessToken,
      method: "PATCH",
      body: dashboardBody(input),
    }),
  );
}

export async function deleteWingDashboard(
  accessToken: string,
  wingId: string,
  dashboardId: string,
): Promise<void> {
  await apiFetch<void>(`/admin/wings/${seg(wingId)}/dashboards/${seg(dashboardId)}`, {
    accessToken,
    method: "DELETE",
  });
}

export async function listDashboardVersions(
  accessToken: string,
  wingId: string,
  dashboardId: string,
): Promise<DashboardVersion[]> {
  const rows = await apiFetch<Raw[]>(
    `/admin/wings/${seg(wingId)}/dashboards/${seg(dashboardId)}/versions`,
    { accessToken },
  );
  return rows.map(mapVersion);
}

export async function getDashboardVersion(
  accessToken: string,
  wingId: string,
  dashboardId: string,
  versionId: string,
): Promise<DashboardVersionDetail> {
  const raw = await apiFetch<Raw>(
    `/admin/wings/${seg(wingId)}/dashboards/${seg(dashboardId)}/versions/${seg(versionId)}`,
    { accessToken },
  );
  return { ...mapVersion(raw), html: str(raw.html) };
}

export async function restoreDashboardVersion(
  accessToken: string,
  wingId: string,
  dashboardId: string,
  versionId: string,
): Promise<Dashboard> {
  return mapDashboard(
    await apiFetch<Raw>(
      `/admin/wings/${seg(wingId)}/dashboards/${seg(dashboardId)}/versions/${seg(versionId)}/restore`,
      { accessToken, method: "POST" },
    ),
  );
}

/* ---- end users ------------------------------------------------------------ */

export async function listAvailableWings(accessToken: string): Promise<AvailableWing[]> {
  const rows = await apiFetch<Raw[]>("/api/wings/available", { accessToken });
  return rows.map((row) => ({
    id: str(row.id),
    slug: str(row.slug),
    name: str(row.name),
    designation: str(row.designation),
    intro: str(row.intro),
    avatarUrl: nullableStr(row.avatar_url),
    members: Array.isArray(row.members)
      ? (row.members as Raw[]).map((member) => ({
          type: str(member.type) as WingMemberType,
          slug: str(member.slug),
          name: str(member.name),
          description: str(member.description),
        }))
      : [],
  }));
}

export async function listMyWingDashboards(
  accessToken: string,
  wingId: string,
): Promise<DashboardSummary[]> {
  const rows = await apiFetch<Raw[]>(`/api/wings/${seg(wingId)}/dashboards`, { accessToken });
  return rows.map(mapDashboardSummary);
}

export async function openMyWingDashboard(
  accessToken: string,
  wingId: string,
  dashboardId: string,
): Promise<Dashboard> {
  return mapDashboard(
    await apiFetch<Raw>(`/api/wings/${seg(wingId)}/dashboards/${seg(dashboardId)}`, {
      accessToken,
    }),
  );
}

export async function callDashboardTool(
  accessToken: string,
  wingId: string,
  dashboardId: string,
  toolId: string,
  fn: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const raw = await apiFetch<{ ok: boolean; result: unknown }>(
    `/api/wings/${seg(wingId)}/dashboards/${seg(dashboardId)}/tools/${seg(toolId)}/call`,
    { accessToken, method: "POST", body: { function: fn, arguments: args } },
  );
  return raw.result;
}

export async function runWingTarget(
  accessToken: string,
  wingId: string,
  kind: "team" | "workflow",
  ref: string,
  message: string,
  sessionId?: string,
): Promise<WingRunResult> {
  const raw = await apiFetch<Raw>(
    `/v1/wings/${seg(wingId)}/${kind === "team" ? "teams" : "workflows"}/${seg(ref)}/runs`,
    {
      accessToken,
      method: "POST",
      body: { message, ...(sessionId ? { session_id: sessionId } : {}), stream: false },
    },
  );
  return {
    sessionId: str(raw.session_id),
    runId: nullableStr(raw.run_id),
    status: (str(raw.status) || "completed") as WingRunResult["status"],
    content: str(raw.content),
    error: nullableStr(raw.error),
    approvalIds: Array.isArray(raw.approval_ids) ? (raw.approval_ids as string[]) : [],
  };
}

/** Collect the RunContent text of a server-sent event body. */
export function collectRunContent(sseText: string): { content: string; error: string | null } {
  let content = "";
  let error: string | null = null;
  for (const line of sseText.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    try {
      const payload = JSON.parse(line.slice(6)) as Raw;
      if (payload.event === "RunContent" && typeof payload.content === "string") {
        content += payload.content;
      } else if (payload.event === "RunError") {
        error = str(payload.content) || str(payload.error) || "Run failed";
      }
    } catch {
      // ignore keep-alives and partial lines
    }
  }
  return { content, error };
}

/**
 * Run a published agent once and wait for its full reply.
 *
 * Non-admins may run an agent only from a wing dashboard that allows it, so
 * dashboards pass their wing and dashboard ids; the server checks both.
 */
export async function runAgentOnce(
  accessToken: string,
  agentId: string,
  message: string,
  sessionId?: string,
  from?: { wingId: string; dashboardId?: string | null },
): Promise<WingRunResult> {
  const session = sessionId || randomUuid();
  const body = new FormData();
  body.set("message", message);
  body.set("agent_config_id", agentId);
  body.set("session_id", session);
  body.set("stream", "false");
  if (from?.wingId) body.set("wing_id", from.wingId);
  if (from?.dashboardId) body.set("dashboard_id", from.dashboardId);
  const access = unpackAccessContext(accessToken);
  const response = await fetch(agentOsUrl("/v1/agents/tenant-agent/runs"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${access.token}`,
      ...(access.platformTenantId ? { "X-Platform-Tenant-ID": access.platformTenantId } : {}),
      ...devTenantHeaders(),
    },
    body,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new ApiError(`Agent run failed (${response.status})`, response.status, text.slice(0, 300));
  }
  const { content, error } = collectRunContent(text);
  return {
    sessionId: session,
    runId: null,
    status: error ? "error" : "completed",
    content,
    error,
    approvalIds: [],
  };
}
