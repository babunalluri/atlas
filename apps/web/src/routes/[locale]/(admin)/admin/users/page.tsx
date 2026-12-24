import { UserList } from "@/components/users/UserList";
import {
  getUsersSummary,
  getWorkspaceInfo,
  listServiceAccounts,
  listTenantUsers,
} from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import { listDepartments } from "@/lib/api/wings";

async function render(token: string) {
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
    />
  );
}

export default function UsersPage() {
  return <AdminView load={(token) => render(token)} />;
}
