import { ScheduleManager } from "@/components/schedules/ScheduleManager";
import { listSchedules, listScheduleTargets } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const [schedules, targets] = await Promise.all([
    listSchedules(token),
    listScheduleTargets(token),
  ]);
  return <ScheduleManager schedules={schedules} targets={targets} />;
}

export default function SchedulesPage() {
  return <AdminView load={(token) => render(token)} />;
}
