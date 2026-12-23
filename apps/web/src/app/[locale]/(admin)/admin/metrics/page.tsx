import { WorkspaceDashboard } from "@/components/metrics/WorkspaceDashboard";
import { getWorkspaceDashboard } from "@/lib/api/admin";
import { getServerAgentOsToken } from "@/lib/auth/server-token";

export const dynamic = "force-dynamic";

export default async function MetricsPage() {
  const data = await getWorkspaceDashboard(await getServerAgentOsToken());
  return (
    <div className="h-full overflow-y-auto px-5 py-8">
      <WorkspaceDashboard initialData={data} />
    </div>
  );
}
