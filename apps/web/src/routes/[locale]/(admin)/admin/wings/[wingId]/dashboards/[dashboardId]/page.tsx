import { AdminView } from "@/components/layout/AdminView";
import { DashboardEditor } from "@/components/wings/DashboardEditor";
import { ApiError } from "@/lib/agentos/client";
import { getWing, getWingDashboard, listDashboardTargetOptions } from "@/lib/api/wings";
import { notFound, type PageProps } from "@/lib/router";

function missingAsNotFound(reason: unknown): never {
  if (reason instanceof ApiError && (reason.status === 404 || reason.status === 422)) {
    return notFound();
  }
  throw reason;
}

/** `/admin/wings/{wing}/dashboards/new` creates; any other id edits. */
async function render(token: string, wingId: string, dashboardId: string) {
  const [wing, options, dashboard] = await Promise.all([
    getWing(token, wingId).catch(missingAsNotFound),
    listDashboardTargetOptions(token, wingId).catch(missingAsNotFound),
    dashboardId === "new"
      ? Promise.resolve(null)
      : getWingDashboard(token, wingId, dashboardId).catch(missingAsNotFound),
  ]);
  return <DashboardEditor wing={wing} initial={dashboard} options={options} />;
}

export default function WingDashboardPage({
  params,
}: PageProps<{ wingId: string; dashboardId: string }>) {
  return (
    <AdminView load={(token) => render(token, params.wingId, params.dashboardId)} />
  );
}
