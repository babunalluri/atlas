import { AdminView } from "@/components/layout/AdminView";
import { StorageCreate } from "@/components/storages/StorageCreate";

export default function NewStoragePage() {
  return <AdminView load={async () => <StorageCreate />} />;
}
