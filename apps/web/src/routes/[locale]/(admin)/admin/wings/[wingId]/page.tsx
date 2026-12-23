import { AdminView } from "@/components/layout/AdminView";
import { WingEditor } from "@/components/wings/WingEditor";
import { ApiError } from "@/lib/agentos/client";
import {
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
  const [departments, teams, workflows, tools, users, dashboards] = await Promise.all([
    listDepartments(token),
    listTeams(token),
    listWorkflows(token),
    listToolDefinitions(token),
    listTenantUsers(token),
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
