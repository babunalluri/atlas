import { AdminView } from "@/components/layout/AdminView";
import { TableDetail } from "@/components/storages/TableDetail";
import { ApiError } from "@/lib/agentos/client";
import { getStorage, getTable } from "@/lib/api/storages";
import { notFound, type PageProps } from "@/lib/router";

async function render(token: string, storageId: string, tableName: string) {
  try {
    const [storage, table] = await Promise.all([
      getStorage(token, storageId),
      getTable(token, storageId, tableName),
    ]);
    return <TableDetail key={`${storage.id}:${table.name}`} storage={storage} initial={table} />;
  } catch (reason) {
    if (reason instanceof ApiError && (reason.status === 404 || reason.status === 422)) notFound();
    throw reason;
  }
}

export default function StorageTablePage({ params }: PageProps) {
  const { storageId, tableName } = params as { storageId: string; tableName: string };
  return <AdminView load={(token) => render(token, storageId, decodeURIComponent(tableName))} />;
}
