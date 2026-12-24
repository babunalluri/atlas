import { AdminView } from "@/components/layout/AdminView";
import { StorageDetail } from "@/components/storages/StorageDetail";
import { ApiError } from "@/lib/agentos/client";
import { getStorage } from "@/lib/api/storages";
import { notFound, type PageProps } from "@/lib/router";

async function render(token: string, storageId: string) {
  try {
    const row = await getStorage(token, storageId);
    return <StorageDetail key={row.id} initial={row} />;
  } catch (reason) {
    if (reason instanceof ApiError && (reason.status === 404 || reason.status === 422)) notFound();
    throw reason;
  }
}

export default function StorageDetailPage({ params }: PageProps) {
  const { storageId } = params as { storageId: string };
  return <AdminView load={(token) => render(token, storageId)} />;
}
