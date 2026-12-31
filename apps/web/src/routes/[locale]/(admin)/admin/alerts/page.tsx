import { AlertsPanel } from "@/components/alerts/AlertsPanel";
import { AdminView } from "@/components/layout/AdminView";
import { getAlerts } from "@/lib/api/alerts";

async function render(token: string) {
  return <AlertsPanel initial={await getAlerts(token)} />;
}

export default function AlertsPage() {
  return <AdminView load={(token) => render(token)} />;
}
