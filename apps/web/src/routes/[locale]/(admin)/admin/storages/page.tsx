import { AdminView } from "@/components/layout/AdminView";
import { StorageList } from "@/components/storages/StorageList";
import { listStorages } from "@/lib/api/storages";

async function render(token: string) {
  return <StorageList initial={await listStorages(token)} />;
}

export default function StoragesPage() {
  return <AdminView load={(token) => render(token)} />;
}
