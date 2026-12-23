import { UserList } from "@/components/users/UserList";
import { listTenantUsers } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";

async function render(token: string) {
  const users = await listTenantUsers(token);
  return <UserList initialUsers={users} />;
}

export default function UsersPage() {
  return <AdminView load={(token) => render(token)} />;
}
