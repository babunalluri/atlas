import { WorkspaceDashboard } from "@/components/metrics/WorkspaceDashboard";
import { getWorkspaceDashboard } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const data = await getWorkspaceDashboard(token);
  return (
    <div className="h-full overflow-y-auto px-5 py-8">
      <WorkspaceDashboard initialData={data} />
    </div>
  );
}

export default function MetricsPage() {
  return <AdminView load={(token) => render(token)} />;
}
