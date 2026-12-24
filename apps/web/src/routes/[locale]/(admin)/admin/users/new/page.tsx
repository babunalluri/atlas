import { UserEditor } from "@/components/users/UserEditor";
import { listTeams, listTenantUsers, listWorkflows } from "@/lib/api/admin";
import { AdminView } from "@/components/layout/AdminView";
import { listDepartments, listWings } from "@/lib/api/wings";
import type { PageProps } from "@/lib/router";

async function render(token: string, {
  searchParams,
}: {
  searchParams: { name?: string; type?: string };
}) {
  const [workflows, teams, users, wings, departments] = await Promise.all([
    listWorkflows(token),
    listTeams(token),
    listTenantUsers(token),
    listWings(token).then((page) => page.items, () => []),
    listDepartments(token).catch(() => []),
  ]);
  const params = searchParams;

  return (
    <UserEditor
      mode="create"
      workflows={workflows}
      teams={teams}
      wings={wings}
      departments={departments}
      defaultDisplayName={params.name?.trim() ?? ""}
      initialAccountType={params.type === "service" ? "service" : "human"}
      takenEmails={users
        .map((user) => user.email)
        .filter((email): email is string => Boolean(email))}
    />
  );
}

export default function NewUserPage({ searchParams }: PageProps) {
  return <AdminView load={(token) => render(token, { searchParams: Object.fromEntries(searchParams) as never })} />;
}
