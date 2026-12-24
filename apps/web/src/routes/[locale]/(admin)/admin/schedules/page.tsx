import { ScheduleManager } from "@/components/schedules/ScheduleManager";
import { getScheduleCatalog, listSchedules } from "@/lib/api/schedules";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const [schedules, catalog] = await Promise.all([
    listSchedules(token, "admin", "org"),
    getScheduleCatalog(token),
  ]);
  return <ScheduleManager initial={schedules} catalog={catalog} />;
}

export default function SchedulesPage() {
  return <AdminView load={(token) => render(token)} />;
}
