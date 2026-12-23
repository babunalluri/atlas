import { ApprovalsPanel } from "@/components/agent-builder/ApprovalsPanel";
import { listApprovals } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const approvals = await listApprovals(token);
  return <ApprovalsPanel initial={approvals} />;
}

export default function ApprovalsPage() {
  return <AdminView load={(token) => render(token)} />;
}
