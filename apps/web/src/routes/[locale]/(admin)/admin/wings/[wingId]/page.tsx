import { AdminView } from "@/components/layout/AdminView";
import { WingEditor } from "@/components/wings/WingEditor";
import { ApiError } from "@/lib/agentos/client";
import {
  getWorkspaceInfo,
  listTeams,
  listTenantUsers,
  listToolDefinitions,
  listWorkflows,
} from "@/lib/api/admin";
import { getWing, listDepartments, listWingDashboards } from "@/lib/api/wings";
import { notFound, type PageProps } from "@/lib/router";

async function render(token: string, wingId: string) {
  const wing = await getWing(token, wingId).catch((reason: unknown) => {
    if (reason instanceof ApiError && (reason.status === 404 || reason.status === 422)) {
      return notFound();
    }
    throw reason;
  });
  // Only admins choose people; builders get the wing without the People tab.
  const loadUsers = async () => {
    const workspace = await getWorkspaceInfo(token).catch(() => null);
    if (workspace?.can_administer === false) return null;
    return listTenantUsers(token).catch((reason: unknown) => {
      if (reason instanceof ApiError && reason.status === 403) return null;
      throw reason;
    });
  };
  const [departments, teams, workflows, tools, users, dashboards] = await Promise.all([
    listDepartments(token),
    listTeams(token),
    listWorkflows(token),
    listToolDefinitions(token),
    loadUsers(),
    listWingDashboards(token, wing.id),
  ]);
  return (
    <WingEditor
      initial={wing}
      departments={departments}
      catalog={{ teams, workflows, tools, users }}
      dashboards={dashboards}
    />
  );
}

export default function WingEditorPage({ params }: PageProps<{ wingId: string }>) {
  return <AdminView load={(token) => render(token, params.wingId)} />;
}
