import { ActivityDetailView } from "@/components/activities/ActivityDetailView";
import { AdminView } from "@/components/layout/AdminView";
import { getActivity } from "@/lib/api/activities";
import type { PageProps } from "@/lib/router";

async function render(token: string, { params }: { params: { activityId: string } }) {
  const activity = await getActivity(token, params.activityId);
  return <ActivityDetailView initial={activity} />;
}

export default function ActivityPage({ params }: PageProps) {
  return <AdminView load={(token) => render(token, { params: params as never })} />;
}
