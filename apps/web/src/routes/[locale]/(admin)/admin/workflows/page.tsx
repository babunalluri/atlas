import { WorkflowList } from "@/components/workflow-builder/WorkflowList";
import { listWorkflowCatalog } from "@/lib/api/admin";
import type { CatalogPage, WorkflowSummary } from "@/lib/api/types";
import { AdminView } from "@/components/layout/AdminView";

const EMPTY: CatalogPage<WorkflowSummary> = {
  items: [],
  total: 0,
  page: 1,
  pageSize: 25,
};

async function render(token: string) {
  let initial = EMPTY;
  try {
    initial = await listWorkflowCatalog(token, {
      page: 1,
      pageSize: 25,
    });
  } catch {
    initial = EMPTY;
  }

  return <WorkflowList initial={initial} />;
}

export default function WorkflowsPage() {
  return <AdminView load={(token) => render(token)} />;
}
