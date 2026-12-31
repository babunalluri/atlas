import { TeamList } from "@/components/team-builder/TeamList";
import { listTeamCatalog } from "@/lib/api/admin";
import type { CatalogPage, TeamSummary } from "@/lib/api/types";
import { AdminView } from "@/components/layout/AdminView";

const EMPTY: CatalogPage<TeamSummary> = {
  items: [],
  total: 0,
  page: 1,
  pageSize: 25,
};

async function render(token: string) {
  let initial = EMPTY;
  try {
    initial = await listTeamCatalog(token, {
      page: 1,
      pageSize: 25,
    });
  } catch {
    initial = EMPTY;
  }

  return <TeamList initial={initial} />;
}

export default function TeamsPage() {
  return <AdminView load={(token) => render(token)} />;
}
