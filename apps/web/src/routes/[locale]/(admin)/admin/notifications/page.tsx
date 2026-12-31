import { NotificationsPanel } from "@/components/notifications/NotificationsPanel";
import { AdminView } from "@/components/layout/AdminView";
import { listTenantUsers } from "@/lib/api/admin";
import { listNotificationTypes, listNotifications } from "@/lib/api/notifications";
import type { PageProps } from "@/lib/router";

async function render(token: string, userId: string | null) {
  const [users, types, page] = await Promise.all([
    listTenantUsers(token),
    listNotificationTypes(token),
    listNotifications(token),
  ]);
  return (
    <NotificationsPanel users={users} types={types} initialPage={page} prefillUserId={userId} />
  );
}

export default function NotificationsPage({ searchParams }: PageProps) {
  return <AdminView load={(token) => render(token, searchParams.get("userId"))} />;
}
