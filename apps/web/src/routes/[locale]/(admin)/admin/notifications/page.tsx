import { NotificationsPanel } from "@/components/notifications/NotificationsPanel";
import { listSentNotifications, listTenantUsers } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  searchParams,
}: {
  searchParams: { userId?: string };
}) {
  const params = searchParams;
  const [users, sent] = await Promise.all([
    listTenantUsers(token),
    listSentNotifications(token),
  ]);
  return (
    <NotificationsPanel
      users={users}
      initialSent={sent}
      prefillUserId={params.userId ?? null}
    />
  );
}

export default function NotificationsPage({ searchParams }: PageProps) {
  return <AdminView load={(token) => render(token, { searchParams: Object.fromEntries(searchParams) as never })} />;
}
