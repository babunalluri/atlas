import { UserList } from "@/components/users/UserList";
import {
  getUsersSummary,
  getWorkspaceInfo,
  listTenantUsers,
} from "@/lib/api/admin";
import { listServiceAccounts } from "@/lib/api/api-keys";
import type { PageProps } from "@/lib/router";
import { AdminView } from "@/components/layout/AdminView";
import { listDepartments } from "@/lib/api/wings";

async function render(token: string, type: string | null) {
  const [users, summary, departments, serviceAccounts, workspace] = await Promise.all([
    listTenantUsers(token),
    getUsersSummary(token).catch(() => null),
    listDepartments(token).catch(() => []),
    listServiceAccounts(token).catch(() => []),
    getWorkspaceInfo(token).catch(() => null),
  ]);
  return (
    <UserList
      initialUsers={users}
      initialSummary={summary}
      departments={departments}
      serviceAccounts={serviceAccounts}
      meId={workspace?.user_id ?? null}
      initialKind={type === "service" ? "service" : type === "people" ? "people" : "all"}
    />
  );
}

export default function UsersPage({ searchParams }: PageProps) {
  const type = searchParams.get("type");
  return <AdminView load={(token) => render(token, type)} />;
}
