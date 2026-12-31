import { ActivityList } from "@/components/activities/ActivityList";
import { AdminView } from "@/components/layout/AdminView";
import { ACTIVITY_PAGE_SIZE, getActivityFilters, listActivities } from "@/lib/api/activities";

async function render(token: string) {
  const [page, choices] = await Promise.all([
    listActivities(token, { page: 1, pageSize: ACTIVITY_PAGE_SIZE }),
    getActivityFilters(token),
  ]);
  return <ActivityList initial={page} choices={choices} />;
}

export default function ActivitiesPage() {
  return <AdminView load={(token) => render(token)} />;
}
