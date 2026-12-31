import { AdminView } from "@/components/layout/AdminView";
import { WingList } from "@/components/wings/WingList";
import { listDepartments, listWings } from "@/lib/api/wings";

async function render(token: string) {
  const [wings, departments] = await Promise.all([
    listWings(token).catch(() => ({ items: [], counts: {} })),
    listDepartments(token).catch(() => []),
  ]);
  return <WingList initial={wings} departments={departments} />;
}

export default function WingsPage() {
  return <AdminView load={(token) => render(token)} />;
}
