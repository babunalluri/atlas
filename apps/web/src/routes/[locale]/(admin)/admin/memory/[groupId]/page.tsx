import { AdminView } from "@/components/layout/AdminView";
import { GroupDetail } from "@/components/memory/GroupDetail";
import { ApiError } from "@/lib/agentos/client";
import { getGroup } from "@/lib/api/memory";
import { notFound, type PageProps } from "@/lib/router";

async function render(token: string, groupId: string) {
  try {
    const row = await getGroup(token, groupId);
    return <GroupDetail key={row.id} initial={row} />;
  } catch (reason) {
    if (reason instanceof ApiError && (reason.status === 404 || reason.status === 422)) notFound();
    throw reason;
  }
}

export default function MemoryGroupPage({ params }: PageProps) {
  const { groupId } = params as { groupId: string };
  return <AdminView load={(token) => render(token, groupId)} />;
}
