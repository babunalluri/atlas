import { AgentList } from "@/components/agent-builder/AgentList";
import { listAgentCatalog } from "@/lib/api/admin";
import type { CatalogPage, AgentSummary } from "@/lib/api/types";
import { AdminView } from "@/components/layout/AdminView";

const EMPTY: CatalogPage<AgentSummary> = {
  items: [],
  total: 0,
  page: 1,
  pageSize: 25,
};

async function render(token: string) {
  let initial = EMPTY;
  try {
    initial = await listAgentCatalog(token, {
      page: 1,
      pageSize: 25,
    });
  } catch {
    initial = EMPTY;
  }

  return <AgentList initial={initial} />;
}

export default function AgentsPage() {
  return <AdminView load={(token) => render(token)} />;
}
